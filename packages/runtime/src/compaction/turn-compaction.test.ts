/**
 * 按执行轮数压缩从配置到一轮开始时的解析。
 *
 * 覆盖范围：`config.ts` 的 `turnCompactionEveryFor` 与 `diagnoseConfig`，以及 `session/turn/prepare.ts` 在轮次开始时
 * 解析轮数（配置不合法时轮次在启动前终止）。主请求经真实 `Session`、真实 `Store` 与本地 HTTP 端点执行。
 * 触发判定与计数由 `agent/src/loop/compact.test.ts` 覆盖，端口的放行条件由 `runtime/src/compaction.test.ts` 覆盖。
 */

import { expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProviderError } from '@qywork/ai'
import type { AgentEvent } from '@qywork/core'
import { ContentStore, listRuns, listSteps, Store } from '@qywork/store'
import { diagnoseConfig, type QyConfig, turnCompactionEveryFor } from '../config.ts'
import { Session } from '../session.ts'

const blobs = new ContentStore(':memory:')

function config(baseUrl: string, extra: Record<string, unknown>): QyConfig {
  return {
    active: { provider: 'relay', model: 'claude-opus-5-5' },
    providers: {
      relay: {
        kind: 'openai_chat_completions',
        apiKey: 'test-key',
        baseUrl,
        models: { 'claude-opus-5-5': {} },
      },
    },
    ...extra,
  } as QyConfig
}

async function harness(extra: Record<string, unknown>) {
  const provider = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        `${[
          { choices: [{ delta: { content: '完成' }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } },
        ]
          .map((e) => `data: ${JSON.stringify(e)}\n\n`)
          .join('')}data: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  })
  const store = new Store({ path: ':memory:' })
  const workspaceRoot = await mkdtemp(join(process.env.QYWORK_TEST_TEMP ?? tmpdir(), 'turn-comp-'))
  const cfg = config(`http://127.0.0.1:${provider.port}/v1`, extra)
  const session = new Session({
    content: blobs,
    store,
    config: cfg,
    workspaceRoot,
    signal: new AbortController().signal,
  })
  const ask = async (prompt: string) => {
    const events: AgentEvent[] = []
    for await (const ev of session.ask(prompt)) events.push(ev)
    return events
  }
  const close = async () => {
    await session.dispose()
    store.close()
    await provider.stop(true)
  }
  return { store, cfg, ask, close }
}

test('开关未开启时不按轮数压缩；开启后取配置的轮数，未配置轮数时取默认的 100', () => {
  const base = config('http://127.0.0.1:1/v1', {})
  expect(turnCompactionEveryFor(base)).toBeNull()
  expect(turnCompactionEveryFor({ ...base, turnCompactionEvery: 60 })).toBeNull()
  expect(
    turnCompactionEveryFor({ ...base, turnCompaction: false, turnCompactionEvery: 60 }),
  ).toBeNull()
  expect(turnCompactionEveryFor({ ...base, turnCompaction: true })).toBe(100)
  expect(turnCompactionEveryFor({ ...base, turnCompaction: true, turnCompactionEvery: 60 })).toBe(
    60,
  )
})

test('配置体检：开关须为布尔值，轮数须为 20 至 500 之间 10 的倍数', () => {
  const base = config('http://127.0.0.1:1/v1', {})
  expect(diagnoseConfig({ ...base, turnCompaction: true, turnCompactionEvery: 100 })).toEqual([])
  expect(diagnoseConfig({ ...base, turnCompaction: 'yes' as never })).toContain(
    'turnCompaction 必须是 true 或 false',
  )
  for (const bad of [15, 510, 25, '100']) {
    const problems = diagnoseConfig({ ...base, turnCompactionEvery: bad as never })
    expect(problems.some((p) => p.startsWith('turnCompactionEvery 必须是'))).toBe(true)
  }
})

test('配置文件中的轮数不合法时，轮次在启动前以配置错误终止，错误码为 invalid_request', async () => {
  // 开关未开启时同样终止：不合法的值不留到开启开关之后才报错。
  for (const extra of [
    { turnCompaction: true, turnCompactionEvery: 15 },
    { turnCompactionEvery: '100' },
  ]) {
    const h = await harness(extra)
    try {
      let failure: unknown = null
      try {
        await h.ask('第一轮')
      } catch (err) {
        failure = err
      }
      expect(failure).toBeInstanceOf(ProviderError)
      expect((failure as ProviderError).code).toBe('invalid_request')
      expect((failure as ProviderError).message).toContain('按执行轮数压缩的轮数不合法')
      const runs = h.store.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM runs').get()
      expect(runs?.n).toBe(0)
    } finally {
      await h.close()
    }
  }
})

test('开启后占用远低于最低触发线的一轮照常完成，不写压缩记录', async () => {
  const h = await harness({ turnCompaction: true, turnCompactionEvery: 20 })
  try {
    const events = await h.ask('第一轮')
    const finished = events.find((e) => e.type === 'run.finished')
    expect(finished?.type === 'run.finished' && finished.stopReason).toBe('completed')
    const started = events.find((e) => e.type === 'run.started')
    const conversationId = started?.type === 'run.started' ? started.conversationId : ''
    const steps = listRuns(h.store, conversationId as never).flatMap((r) =>
      listSteps(h.store, r.id),
    )
    expect(steps.some((s) => s.kind === 'compaction')).toBe(false)
  } finally {
    await h.close()
  }
})
