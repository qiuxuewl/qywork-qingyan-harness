/**
 * 会话历史的整体修改。覆盖范围：`repos/history-edit.ts` 的 `rewindConversation` 与 `forkConversation`。
 */

import { expect, test } from 'bun:test'
import type { ConversationId, MessageId, RunId, StepId, WorkspaceId } from '@qywork/core'
import { Store } from '../db.ts'
import {
  createConversation,
  getConversation,
  listChildConversations,
  listConversations,
} from './conversations.ts'
import { fileReadHash, recordFileRead } from './file-reads.ts'
import { forkConversation, rewindConversation } from './history-edit.ts'
import { appendMessage, listConversationHistoryPage, listMessages } from './messages.ts'
import { createRun, finishRun, listRuns } from './runs.ts'
import { appendStep, listSteps } from './steps.ts'
import { upsertWorkspace } from './workspaces.ts'

function fresh() {
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
  const cv = createConversation(store, {
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    title: '原会话',
  })
  return { store, ws, cv }
}

/** 等待 `Date.now()` 越过 `at`：存储层以 `Date.now()` 取时刻，同一毫秒内的两次写入无法区分先后。 */
async function clockPast(at: number): Promise<void> {
  while (Date.now() <= at) await Bun.sleep(1)
}

interface Turn {
  message: MessageId
  run: RunId
  reply: StepId
  tool: StepId
}

/** 一轮完整的对话：一条用户消息、它发起的轮次、一段回复与一次工具调用。各轮之间时刻不同。 */
async function turn(
  store: Store,
  conversationId: ConversationId,
  workspaceId: WorkspaceId,
  text: string,
  dispatch?: { stepId: StepId; nodeId: string },
): Promise<Turn> {
  await clockPast(Date.now())
  const message = appendMessage(store, { conversationId, role: 'user', content: text })
  const run = createRun(store, {
    conversationId,
    workspaceId,
    provider: 'p',
    model: 'm',
    clientRequestId: crypto.randomUUID(),
    userMessageId: message.id,
    messageIdUpperBound: message.id,
    contextSnapshot: [],
    ...(dispatch ? { dispatch } : {}),
  })
  const reply = appendStep(store, { runId: run.id, seq: 0, kind: 'text', content: `回复：${text}` })
  const tool = appendStep(store, {
    runId: run.id,
    seq: 1,
    kind: 'tool_action',
    toolName: 'read_file',
    payload: { kind: 'tool_call', args: { path: `${text}.md` } } as never,
  })
  finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
  return { message: message.id, run: run.id, reply: reply.id, tool: tool.id }
}

const count = (store: Store, sql: string, ...params: string[]): number =>
  store.db.query<{ n: number }, string[]>(`SELECT COUNT(*) AS n FROM ${sql}`).get(...params)?.n ?? 0

/** 原始失败形状：一轮出错或走偏之后只能新开会话，已有的历史无法截断。 */
test('撤回：删除该消息与其后的消息、轮次和步骤，返回被撤回的消息；此前的内容不变', async () => {
  const { store, ws, cv } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    recordFileRead(store, cv.id, 'a.md', 'hash-a')
    const second = await turn(store, cv.id, ws.id, '第二问')
    recordFileRead(store, cv.id, 'b.md', 'hash-b')
    await turn(store, cv.id, ws.id, '第三问')

    const taken = rewindConversation(store, cv.id, second.message)
    expect(taken).toMatchObject({ id: second.message, content: '第二问' })

    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['第一问'])
    expect(listRuns(store, cv.id).map((r) => r.id)).toEqual([first.run])
    expect(listSteps(store, first.run).map((s) => s.id)).toEqual([first.reply, first.tool])
    expect(count(store, 'steps WHERE run_id = ?', second.run)).toBe(0)
    // 撤回点之后读取的文件需要重新读取，之前的读取记录保留。
    expect(fileReadHash(store, cv.id, 'a.md')).toBe('hash-a')
    expect(fileReadHash(store, cv.id, 'b.md')).toBeNull()
    // 撤回后可以继续发送，新消息排在保留的消息之后。
    await turn(store, cv.id, ws.id, '改问')
    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['第一问', '改问'])
  } finally {
    store.close()
  }
})

test('撤回：消息不属于该会话时返回 null，不修改任何记录', async () => {
  const { store, ws, cv } = fresh()
  try {
    await turn(store, cv.id, ws.id, '第一问')
    const other = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const foreign = await turn(store, other.id, ws.id, '另一条会话')
    expect(rewindConversation(store, cv.id, foreign.message)).toBeNull()
    expect(rewindConversation(store, cv.id, 'ms_missing' as MessageId)).toBeNull()
    expect(listMessages(store, cv.id)).toHaveLength(1)
    expect(listMessages(store, other.id)).toHaveLength(1)
  } finally {
    store.close()
  }
})

test('撤回：被删除的步骤派发出的子会话一并删除，撤回点之前派发的子会话保留', async () => {
  const { store, ws, cv } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    const kept = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: cv.id,
      title: '先派发的',
    })
    await turn(store, kept.id, ws.id, '子任务一', { stepId: first.tool, nodeId: 'n1' })
    const second = await turn(store, cv.id, ws.id, '第二问')
    const dropped = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: cv.id,
      title: '后派发的',
    })
    await turn(store, dropped.id, ws.id, '子任务二', { stepId: second.tool, nodeId: 'n1' })
    // 先派发的子会话在撤回点之后又被续接了一轮：只删除这一轮，子会话保留。
    await turn(store, kept.id, ws.id, '续接', { stepId: second.tool, nodeId: 'n2' })

    rewindConversation(store, cv.id, second.message)

    expect(listChildConversations(store, cv.id).map((c) => c.title)).toEqual(['先派发的'])
    expect(getConversation(store, dropped.id)).toBeNull()
    expect(listMessages(store, kept.id).map((m) => m.content)).toEqual(['子任务一'])
    expect(listRuns(store, kept.id)).toHaveLength(1)
  } finally {
    store.close()
  }
})

test('撤回：压缩投影引用了被删除的记录时清空，只引用保留的记录时不变', async () => {
  const { store, ws, cv } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    const second = await turn(store, cv.id, ws.id, '第二问')
    const third = await turn(store, cv.id, ws.id, '第三问')
    const manifest = (through: string) =>
      store.db
        .query('UPDATE conversations SET compaction_manifest = ? WHERE id = ?')
        .run(
          JSON.stringify({ revision: 1, summaries: [{ through: { messageId: through } }] }),
          cv.id,
        )

    manifest(first.message)
    rewindConversation(store, cv.id, third.message)
    expect(getConversation(store, cv.id)?.compactionManifest).not.toBeNull()

    manifest(second.message)
    rewindConversation(store, cv.id, second.message)
    expect(getConversation(store, cv.id)?.compactionManifest).toBeNull()
  } finally {
    store.close()
  }
})

/** 原始失败形状：想从会话中途改走另一个方向时，只能在原会话上继续，原有的后续内容无法保留。 */
test('分叉：复制截至该消息的消息、轮次与步骤到新会话，原会话不变，两边的 id 互不相同', async () => {
  const { store, ws, cv } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    recordFileRead(store, cv.id, 'a.md', 'hash-a')
    const second = await turn(store, cv.id, ws.id, '第二问')
    await turn(store, cv.id, ws.id, '第三问')
    // 第三轮中读取的文件。
    recordFileRead(store, cv.id, 'c.md', 'hash-c')

    const fork = forkConversation(store, cv.id, second.message, '原会话（分叉）')
    expect(fork).toMatchObject({
      title: '原会话（分叉）',
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: null,
      compactionManifest: null,
    })
    const forkId = fork!.id
    expect(forkId).not.toBe(cv.id)

    // 新会话：前两轮，内容与顺序相同，id 全部是新的。
    const page = listConversationHistoryPage(store, forkId, { limit: 10 })
    expect(page.messages.map((m) => m.content)).toEqual(['第一问', '第二问'])
    expect(page.runs).toHaveLength(2)
    expect(page.steps.map((s) => s.content ?? s.toolName)).toEqual([
      '回复：第一问',
      'read_file',
      '回复：第二问',
      'read_file',
    ])
    const copied = [...page.messages, ...page.runs, ...page.steps].map((x) => String(x.id))
    const original = [first, second].flatMap((t) => [t.message, t.run, t.reply, t.tool]) as string[]
    expect(copied.some((id) => original.includes(id))).toBe(false)
    expect(page.runs.map((r) => r.userMessageId)).toEqual(page.messages.map((m) => m.id))
    expect(page.runs.every((r) => r.status === 'done')).toBe(true)

    // 原会话不变。
    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['第一问', '第二问', '第三问'])
    expect(listRuns(store, cv.id)).toHaveLength(3)
    // 分叉点之前的文件读取记录带到新会话，之后的不带。
    expect(fileReadHash(store, forkId, 'a.md')).toBe('hash-a')
    expect(fileReadHash(store, forkId, 'c.md')).toBeNull()
    // 新会话出现在会话列表中；继续发送的消息排在复制的消息之后。
    expect(listConversations(store, ws.id).map((c) => c.id)).toContain(forkId)
    await turn(store, forkId, ws.id, '换个方向')
    expect(listMessages(store, forkId).map((m) => m.content)).toEqual([
      '第一问',
      '第二问',
      '换个方向',
    ])
  } finally {
    store.close()
  }
})

test('分叉：正文与参数中引用的步骤、资源 id 换成新 id，附件路径改到新会话名下', async () => {
  const { store, ws, cv } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    store.db
      .query(
        `INSERT INTO intermediate_resources (id, run_id, step_id, tool_name, source_type, status, content_hash, size_bytes, coverage, created_at)
         VALUES ('rs_0000000000res1', ?, ?, 'run_command', 'shell', 'complete', 'hash-out', 10, '{}', ?)`,
      )
      .run(first.run, first.tool, Date.now())
    // 续接调用在参数中引用首次调用的步骤 id；工具结果的正文中引用资源 id。
    appendStep(store, {
      runId: first.run,
      seq: 2,
      kind: 'tool_action',
      toolName: 'workflow',
      content: '完整输出见 rs_0000000000res1',
      payload: { kind: 'tool_call', args: { workflowId: first.tool } } as never,
    })
    store.db
      .query('UPDATE messages SET attachments = ? WHERE id = ?')
      .run(
        JSON.stringify([{ name: 'a.png', path: `/home/attachments/${cv.id}/a.png` }]),
        first.message,
      )

    const fork = forkConversation(store, cv.id, null, '分叉')!
    const page = listConversationHistoryPage(store, fork.id, { limit: 10 })
    const resource = store.db
      .query<{ id: string; step_id: string }, [string]>(
        'SELECT id, step_id FROM intermediate_resources WHERE run_id = ?',
      )
      .get(String(page.runs[0]?.id))
    const [, tool, workflow] = page.steps
    expect(resource?.id).not.toBe('rs_0000000000res1')
    expect(resource?.step_id).toBe(String(tool?.id))
    expect(workflow?.content).toBe(`完整输出见 ${resource?.id}`)
    expect((workflow?.payload as unknown as { args: { workflowId: string } }).args.workflowId).toBe(
      String(tool?.id),
    )
    expect(page.messages[0]?.attachments).toEqual([
      { name: 'a.png', path: `/home/attachments/${fork.id}/a.png` },
    ] as never)
    // 原会话的资源仍在原处。
    expect(count(store, 'intermediate_resources WHERE run_id = ?', first.run)).toBe(1)
  } finally {
    store.close()
  }
})

test('分叉：会话或消息不存在时返回 null，不新建会话', async () => {
  const { store, ws, cv } = fresh()
  try {
    await turn(store, cv.id, ws.id, '第一问')
    expect(forkConversation(store, 'cv_missing' as ConversationId, null, 'x')).toBeNull()
    expect(forkConversation(store, cv.id, 'ms_missing' as MessageId, 'x')).toBeNull()
    expect(listConversations(store, ws.id)).toHaveLength(1)
  } finally {
    store.close()
  }
})
