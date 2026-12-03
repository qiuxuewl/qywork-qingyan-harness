/**
 * 覆盖 `loop/index.ts` 与 `loop/run-state.ts` 的重申：占用跨过间隔的整数倍时把 `LoopDeps.reminder` 的正文
 * 追加到 transcript 末尾，写入一条执行事实，此后各次请求在原位置携带它。
 */

import { expect, test } from 'bun:test'
import type { ChatRequest, LlmAdapter } from '@qywork/ai'
import { AgentLoop } from '../index.ts'
import { ToolRegistry } from '../registry.ts'
import { baseCtx, fakeAdapter, noopPersistence } from './fixtures.test-helper.ts'
import type { RunInput } from './types.ts'

const REMINDER = '重申：回复保持简短'

/** 一个按调用次序返回指定长度正文的工具：第一次的结果使占用跨过间隔，之后的结果很短。 */
function registryWith(sizes: number[]): ToolRegistry {
  const registry = new ToolRegistry()
  let calls = 0
  registry.register({
    name: 'fetch_text',
    description: '返回一段正文。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    verb: '读取',
    category: 'context',
    facet: '测试',
    summary: '测试夹具',
    permissionEffect: 'internal_control',
    async fn() {
      return { status: 'success', message: '正文'.repeat(sizes[calls++] ?? 1) }
    },
  })
  return registry
}

async function runLoop(
  rounds: number,
  sizes: number[],
  reminder: { text: string; everyTokens: number } | null,
  input: Partial<RunInput> = {},
) {
  const seen: ChatRequest[] = []
  const notices: string[] = []
  const calls = Array.from({ length: rounds }, (_, i) => [
    { id: `call_${i}`, name: 'fetch_text', arguments: {} },
  ])
  const inner = fakeAdapter([...calls, null])
  const adapter: LlmAdapter = {
    ...inner,
    async *stream(req: ChatRequest) {
      seen.push(req)
      yield* inner.stream(req)
    },
  }
  const persist = noopPersistence()
  const loop = new AgentLoop({
    adapter,
    registry: registryWith(sizes),
    systemPrompt: 'sys',
    persist: {
      ...persist,
      landUserStep: (runId, seq, step) => {
        if (step.notice) notices.push(step.text)
        return persist.landUserStep(runId, seq, step)
      },
    },
    makeToolContext: (runId) => baseCtx(runId),
    ...(reminder ? { reminder } : {}),
  })
  for await (const _ of loop.run({
    compactPercent: 80,
    runId: 'rn_reminder' as never,
    history: [{ role: 'user', content: '开始' }],
    signal: new AbortController().signal,
    ...input,
  })) {
    // 只检查发出的请求与写入的执行事实。
  }
  /** 每次请求中重申正文所在的消息下标。 */
  const positions = seen.map((req) =>
    req.messages.flatMap((m, i) => (m.role === 'user' && m.content === REMINDER ? [i] : [])),
  )
  return { seen, notices, positions }
}

/** 原始失败形状：用户提示词只在系统提示词中出现一次，上下文增长后与当前位置相距很远，模型逐渐不再遵循。 */
test('占用跨过间隔的整数倍时在末尾重申一次，此后在原位置保留，不重复追加', async () => {
  // 第一批工具结果约两千 token，使第二次请求跨过 1000 的整数倍；第二批很短，第三次请求不再跨过。
  const { seen, notices, positions } = await runLoop(2, [1000, 1], {
    text: REMINDER,
    everyTokens: 1000,
  })
  expect(seen).toHaveLength(3)
  expect(positions[0]).toEqual([])
  // 重申位于第二次请求的末尾，在工具结果之后。
  expect(positions[1]).toEqual([seen[1]!.messages.length - 1])
  expect(seen[1]!.messages.at(-2)?.role).toBe('tool')
  // 第三次请求没有再次追加，原有的一条留在原位置。
  expect(positions[2]).toEqual(positions[1]!)
  expect(notices).toEqual([REMINDER])
})

test('占用继续增长到下一个整数倍时再次重申', async () => {
  // 夹具的适配器每次回报相同的用量，占用读数等于该用量加最近一批工具结果：第二批须比第一批长，读数才继续增长。
  const { positions, notices } = await runLoop(2, [1000, 2000], {
    text: REMINDER,
    everyTokens: 1000,
  })
  expect(positions[1]).toHaveLength(1)
  expect(positions[2]).toHaveLength(2)
  expect(notices).toEqual([REMINDER, REMINDER])
})

test('以上一轮结束时的占用为起点：新一轮的第一次请求跨过整数倍时即重申', async () => {
  const anchor = (tokens: number) => ({
    tokens,
    throughMessageId: null,
    model: 'claude-opus-5',
    headTokens: 0,
    prompt: 0,
    measured: 0,
    envelopeFingerprint: null,
  })
  const reminder = { text: REMINDER, everyTokens: 1000 }
  // 上一轮结束时 995，本轮的用户消息使占用超过 1000。
  const crossed = await runLoop(0, [], reminder, { anchor: anchor(995) })
  expect(crossed.positions[0]).toEqual([crossed.seen[0]!.messages.length - 1])
  // 上一轮结束时已在同一区间内，本轮没有跨过。
  const within = await runLoop(0, [], reminder, { anchor: anchor(1200) })
  expect(within.positions[0]).toEqual([])
})

test('未提供重申正文时不追加任何消息', async () => {
  const { positions, notices } = await runLoop(2, [1000, 1000], null)
  expect(positions.flat()).toEqual([])
  expect(notices).toEqual([])
})
