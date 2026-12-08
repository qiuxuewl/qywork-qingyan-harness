/**
 * 按执行轮数压缩从接口的配置到一轮开始时的解析。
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

/** 两个接口：`relay` 是默认接口，`extra` 写入它的配置；`other` 没有设置轮数。 */
function config(baseUrl: string, extra: Record<string, unknown>): QyConfig {
  return {
    active: { provider: 'relay', model: 'claude-opus-5-5' },
    providers: {
      relay: {
        kind: 'openai_chat_completions',
        apiKey: 'test-key',
        baseUrl,
        models: { 'claude-opus-5-5': {} },
        ...extra,
      },
      other: {
        kind: 'openai_chat_completions',
        apiKey: 'test-key',
        baseUrl,
        models: { 'claude-opus-5-5': {} },
      },
    },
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

/** 原始失败形状：轮数是全局设置，只有一个接口需要提前压缩时，其余接口的会话也一并按轮数压缩。 */
test('只有设置了轮数的接口按轮数压缩；没有设置的接口与不存在的接口不压缩', () => {
  expect(turnCompactionEveryFor(config('http://127.0.0.1:1/v1', {}), 'relay')).toBeNull()
  const cfg = config('http://127.0.0.1:1/v1', { turnCompactionEvery: 60 })
  expect(turnCompactionEveryFor(cfg, 'relay')).toBe(60)
  expect(turnCompactionEveryFor(cfg, 'other')).toBeNull()
  expect(turnCompactionEveryFor(cfg, 'missing')).toBeNull()
})

test('配置体检：轮数须为 20 至 500 之间 10 的倍数，问题写明是哪个接口', () => {
  expect(diagnoseConfig(config('http://127.0.0.1:1/v1', { turnCompactionEvery: 100 }))).toEqual([])
  for (const bad of [15, 510, 25, '100']) {
    const problems = diagnoseConfig(config('http://127.0.0.1:1/v1', { turnCompactionEvery: bad }))
    expect(problems.some((p) => p.startsWith('接口 relay 的 turnCompactionEvery 必须是'))).toBe(
      true,
    )
  }
})

test('配置文件中的轮数不合法时，轮次在启动前以配置错误终止，错误码为 invalid_request', async () => {
  for (const extra of [{ turnCompactionEvery: 15 }, { turnCompactionEvery: '100' }]) {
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

test('设置轮数后占用远低于最低触发线的一轮照常完成，不写压缩记录', async () => {
  const h = await harness({ turnCompactionEvery: 20 })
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
