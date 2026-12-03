/**
 * 撤回与分叉接口。
 *
 * 覆盖范围：`api/conversations.ts` 的 `POST /api/conversations/<id>/rewind` 与 `/fork`：
 * 前置条件（会话存在、不是子会话、没有运行中的轮次）、广播的事件与附件目录的复制。
 * 账本一侧的删除与复制由 `store/src/repos/history-edit.test.ts` 覆盖，此处不重复。
 */

import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversationId, MessageId, WorkspaceId } from '@qywork/core'
import {
  appendMessage,
  createConversation,
  createRun,
  finishRun,
  listConversations,
  listMessages,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { attachmentsDirOf } from './attachments.ts'
import { handleConversationsApi } from './conversations.ts'
import type { ApiRequestDeps } from './types.ts'

const dirs: string[] = []
const homeBefore = process.env.QYWORK_HOME

afterEach(async () => {
  if (homeBefore === undefined) delete process.env.QYWORK_HOME
  else process.env.QYWORK_HOME = homeBefore
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'qywork-history-edit-'))
  dirs.push(home)
  process.env.QYWORK_HOME = home
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
  const cv = createConversation(store, {
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    title: '排查',
  })
  const events: { type: string }[] = []
  const busy = new Set<string>()
  let collected = 0
  const deps = {
    store,
    workspaceId: ws.id,
    workspaceRoot: '/tmp/ws',
    runs: { isBusy: (id: string) => busy.has(id) },
    bus: { publish: (ev: { type: string }) => void events.push(ev) },
    collectGarbage: () => {
      collected++
      return { removed: 0 }
    },
  } as unknown as ApiRequestDeps
  const post = (path: string, body: unknown = {}) => {
    const url = new URL(`http://x${path}`)
    return handleConversationsApi(
      url,
      new Request(url.href, { method: 'POST', body: JSON.stringify(body) }),
      deps,
    )
  }
  return { store, ws, cv, events, busy, post, collected: () => collected }
}

async function turn(store: Store, cv: ConversationId, ws: WorkspaceId, text: string) {
  await Bun.sleep(2)
  const message = appendMessage(store, { conversationId: cv, role: 'user', content: text })
  const run = createRun(store, {
    conversationId: cv,
    workspaceId: ws,
    provider: 'p',
    model: 'm',
    clientRequestId: crypto.randomUUID(),
    userMessageId: message.id,
    messageIdUpperBound: message.id,
    contextSnapshot: [],
  })
  finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
  return message.id
}

test('撤回：返回被撤回的正文，回收正文空间并广播会话更新', async () => {
  const { store, ws, cv, events, post, collected } = await setup()
  try {
    await turn(store, cv.id, ws.id, '第一问')
    const second = await turn(store, cv.id, ws.id, '第二问')
    const res = await post(`/api/conversations/${cv.id}/rewind`, { messageId: second })
    expect(res?.status).toBe(200)
    expect(await res?.json()).toEqual({ ok: true, message: { content: '第二问', attachments: [] } })
    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['第一问'])
    expect(collected()).toBe(1)
    expect(events.map((e) => e.type)).toEqual(['conversation.updated'])
  } finally {
    store.close()
  }
})

test('分叉：新会话的标题带「（分叉）」，广播 conversation.created，附件目录复制到新会话名下', async () => {
  const { store, ws, cv, events, post } = await setup()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    await turn(store, cv.id, ws.id, '第二问')
    await mkdir(attachmentsDirOf(cv.id), { recursive: true })
    await writeFile(join(attachmentsDirOf(cv.id), 'a.txt'), '附件', 'utf8')

    const res = await post(`/api/conversations/${cv.id}/fork`, { messageId: first })
    expect(res?.status).toBe(200)
    const { conversation } = (await res?.json()) as { conversation: { id: string; title: string } }
    expect(conversation.title).toBe('排查（分叉）')
    expect(listMessages(store, conversation.id as ConversationId).map((m) => m.content)).toEqual([
      '第一问',
    ])
    expect(listMessages(store, cv.id)).toHaveLength(2)
    expect(
      await readFile(join(attachmentsDirOf(conversation.id as ConversationId), 'a.txt'), 'utf8'),
    ).toBe('附件')
    expect(events.map((e) => e.type)).toEqual(['conversation.created'])
  } finally {
    store.close()
  }
})

test('会话执行期间、子会话、缺少或不存在的消息一律拒绝，不修改记录', async () => {
  const { store, ws, cv, events, busy, post } = await setup()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    const child = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: cv.id,
    })
    const before = listConversations(store, ws.id).length

    busy.add(cv.id)
    expect((await post(`/api/conversations/${cv.id}/rewind`, { messageId: first }))?.status).toBe(
      409,
    )
    expect((await post(`/api/conversations/${cv.id}/fork`, { messageId: first }))?.status).toBe(409)
    busy.clear()

    expect((await post(`/api/conversations/${child.id}/fork`))?.status).toBe(422)
    expect((await post(`/api/conversations/${cv.id}/rewind`))?.status).toBe(422)
    const missing = { messageId: 'ms_missing' as MessageId }
    expect((await post(`/api/conversations/${cv.id}/rewind`, missing))?.status).toBe(404)
    expect((await post(`/api/conversations/${cv.id}/fork`, missing))?.status).toBe(404)
    expect((await post('/api/conversations/cv_missing/fork'))?.status).toBe(404)

    expect(listMessages(store, cv.id)).toHaveLength(1)
    expect(listConversations(store, ws.id)).toHaveLength(before)
    expect(events).toEqual([])
  } finally {
    store.close()
  }
})
