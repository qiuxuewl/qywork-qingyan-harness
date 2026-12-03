/**
 * 覆盖 `loop/index.ts` 与 `loop/run-state.ts` 的重申：占用跨过间隔的整数倍，或压缩折叠了此前的重申时，
 * 把 `LoopDeps.reminder` 的正文追加到 transcript 末尾，写入一条执行事实，此后各次请求在原位置携带它。
 * 另覆盖 `LoopDeps.runNotice`：每轮开始时追加一次。
 */

import { expect, test } from 'bun:test'
import type { ChatRequest, LlmAdapter, WireMessage } from '@qywork/ai'
import type { CompactionOutcome } from '../compaction.ts'
import type { CompactionPort } from '../index.ts'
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
  compaction?: CompactionPort,
  runNotice?: string,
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
    ...(compaction ? { compaction } : {}),
    ...(runNotice ? { runNotice } : {}),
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

const SUMMARY: WireMessage = { role: 'user', content: '此前对话的摘要', _group: 'summary' }
const EARLIER: WireMessage[] = [
  { role: 'user', content: '较早的要求' },
  { role: 'assistant', content: '较早的回复' },
  { role: 'user', content: '开始' },
]
/** 投影：前两条消息折叠为一条摘要。 */
const folded = (messages: WireMessage[]): WireMessage[] => [SUMMARY, ...messages.slice(2)]

const skipped: CompactionPort = {
  project: folded,
  run: async () => ({ status: 'skipped', reasonCode: 'nothing_to_fold' }),
}

/** 两轮之间的手动压缩与上一轮末尾的压缩：本轮开始时压缩之后还没有请求回执（`contextEstimate` 非空）。 */
test('本轮开始之前有一次压缩尚未发送过请求时，第一次请求之前重申一次，此后不重复追加', async () => {
  // 间隔远大于占用：重申只能来自压缩这一条件。
  const { seen, notices, positions } = await runLoop(
    1,
    [1],
    { text: REMINDER, everyTokens: 1_000_000 },
    {
      history: EARLIER,
      contextEstimate: {
        basedOnProviderRequestId: null,
        model: 'claude-opus-5',
        total: 100,
        measured: 100,
      },
    },
    skipped,
  )
  expect(seen).toHaveLength(2)
  expect(seen[0]!.messages[0]?._group).toBe('summary')
  expect(positions[0]).toEqual([seen[0]!.messages.length - 1])
  // 第二次请求中原有的一条仍在，没有再次追加。
  expect(positions[1]).toEqual(positions[0]!)
  expect(notices).toEqual([REMINDER])
})

/**
 * 原始失败形状：压缩保留的尾部中还有一条较早的重申时不再重申（实测：压缩后保留的重申位于 17 条消息中的第 11 条），
 * 占用回落后要增长到下一个间隔才再次重申。
 */
test('发送前的压缩生效后，压缩后的第一次请求末尾即带有重申；保留的尾部中已有一条较早的重申时同样追加', async () => {
  const outcome: CompactionOutcome = {
    status: 'compacted',
    summarized: true,
    manifest: {
      revision: 1,
      summaries: [],
      compactedMessageCount: 2,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      createdAt: 0,
    },
  }
  let compacted = false
  const { seen, notices, positions } = await runLoop(
    0,
    [],
    { text: REMINDER, everyTokens: 1_000_000 },
    {
      // 较早的一条重申位于折叠线之后，压缩后仍在请求中。
      history: [...EARLIER.slice(0, 2), { role: 'user', content: REMINDER }, EARLIER[2]!],
      // 上一轮结束时的占用已超过软阈值：本轮第一次发送之前即压缩。
      anchor: {
        tokens: 5_000_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
    },
    {
      project: (messages) => (compacted ? folded(messages) : messages),
      async run() {
        compacted = true
        return outcome
      },
    },
  )
  expect(compacted).toBe(true)
  expect(seen).toHaveLength(1)
  expect(seen[0]!.messages[0]?._group).toBe('summary')
  // 较早的一条在摘要之后，新追加的一条在末尾。
  expect(positions[0]).toEqual([1, seen[0]!.messages.length - 1])
  expect(notices).toEqual([REMINDER])
})

test('没有压缩生效时只按间隔重申：历史中有较早的压缩摘要不触发', async () => {
  const { seen, positions, notices } = await runLoop(
    1,
    [1],
    { text: REMINDER, everyTokens: 1_000_000 },
    { history: EARLIER },
    skipped,
  )
  expect(seen[0]!.messages[0]?._group).toBe('summary')
  expect(positions.flat()).toEqual([])
  expect(notices).toEqual([])
})

const NOTICE = '每条消息提醒：完成前先验证'

test('每轮开始时的提醒在第一次请求之前追加一次，位于用户消息之后，此后留在原位置', async () => {
  const { seen, notices } = await runLoop(1, [1], null, {}, undefined, NOTICE)
  expect(seen).toHaveLength(2)
  expect(seen[0]!.messages.map((m) => m.content)).toEqual(['开始', NOTICE])
  expect(seen[1]!.messages[1]?.content).toBe(NOTICE)
  expect(seen[1]!.messages.filter((m) => m.content === NOTICE)).toHaveLength(1)
  expect(notices).toEqual([NOTICE])
})

test('每轮开始时的提醒与重申同时到达时提醒在前', async () => {
  const { seen, notices } = await runLoop(
    0,
    [],
    { text: REMINDER, everyTokens: 1000 },
    {
      anchor: {
        tokens: 995,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
    },
    undefined,
    NOTICE,
  )
  expect(seen[0]!.messages.map((m) => m.content)).toEqual(['开始', NOTICE, REMINDER])
  expect(notices).toEqual([NOTICE, REMINDER])
})

test('未提供重申正文时不追加任何消息', async () => {
  const { positions, notices } = await runLoop(2, [1000, 1000], null)
  expect(positions.flat()).toEqual([])
  expect(notices).toEqual([])
})
