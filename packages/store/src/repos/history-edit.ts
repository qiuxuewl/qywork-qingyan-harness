/**
 * 会话历史的两种整体修改：撤回到一条用户消息之前，与截至一条用户消息分叉出一条新会话。
 *
 * 两者都以用户消息为界：一条用户消息连同它发起的轮次（`runs.user_message_id`）是一个完整的单位，
 * 不在一轮的中间截断。没有 `user_message_id` 的轮次（手动压缩）按发生时间归入相邻的两条消息之间。
 *
 * 调用方必须先确认会话没有运行中的轮次：两者都读取并改写 `runs` 与 `steps`，运行中的轮次仍在向这些行写入。
 */

import {
  type Conversation,
  type ConversationId,
  type Message,
  type MessageId,
  newConversationId,
  newMessageId,
  newResourceId,
  newRunId,
  newStepId,
} from '@qywork/core'
import { readJson, type Store } from '../db.ts'
import { pruneRequestEnvelopes } from '../monitor/envelopes.ts'
import type { MessageRow } from '../rows.ts'
import { getConversation } from './conversations.ts'

type Value = string | number | bigint | boolean | Uint8Array | null
type Row = Record<string, Value>

/** 以 JSON 数组传入一组 id，供 `IN (SELECT value FROM json_each(?))` 使用：id 的数量不受绑定参数个数的限制。 */
const list = (ids: readonly string[]): string => JSON.stringify(ids)

function idsOf(store: Store, sql: string, ...params: (string | number)[]): string[] {
  return store.db
    .query<{ id: string }, (string | number)[]>(sql)
    .all(...params)
    .map((r) => r.id)
}

/**
 * 撤回到一条用户消息之前：删除该消息、其后的全部消息与它们发起的轮次，返回被撤回的这条消息供调用方放回输入框。
 * 步骤、请求记录与中间资源随轮次经外键级联删除；用量账本（`usage_ledger`）没有外键，保持不变。
 *
 * 一并处理三处随之失效的记录：
 * - 被删除的步骤派发出的子会话轮次（`runs.dispatch_step_id`）逐层删除，其后不再有任何轮次、且在撤回点之后创建的子会话整条删除；
 * - 撤回点之后的文件读取记录（`file_reads`）删除：对应的读取结果已不在历史中，保留时写入工具的「先读取」校验仍会通过；
 * - 压缩投影引用了被删除的消息、轮次、步骤或请求时清空：原始记录都保留在账本中，清空后按完整历史重建，超出窗口时重新压缩。
 *
 * 会话或消息不存在时返回 null，不修改任何记录。
 */
export function rewindConversation(
  store: Store,
  conversationId: ConversationId,
  messageId: MessageId,
): Message | null {
  return store.tx(() => {
    const target = store.db
      .query<MessageRow, [string, string]>(
        'SELECT * FROM messages WHERE conversation_id = ? AND id = ?',
      )
      .get(conversationId, messageId)
    if (!target) return null

    const messages = idsOf(
      store,
      'SELECT id FROM messages WHERE conversation_id = ? AND id >= ?',
      conversationId,
      messageId,
    )
    const runs = idsOf(
      store,
      `SELECT id FROM runs WHERE conversation_id = ?
       AND (user_message_id >= ? OR (user_message_id IS NULL AND created_at >= ?))`,
      conversationId,
      messageId,
      target.created_at,
    )
    const steps = idsOf(
      store,
      'SELECT id FROM steps WHERE run_id IN (SELECT value FROM json_each(?))',
      list(runs),
    )
    const requests = idsOf(
      store,
      'SELECT id FROM provider_requests WHERE run_id IN (SELECT value FROM json_each(?))',
      list(runs),
    )

    // 逐层删除：先取得本层步骤派发出的子会话轮次，再删除本层（步骤随之级联删除，删除后无法再查到派发关系）。
    let wave = runs
    while (wave.length > 0) {
      const dispatched = store.db
        .query<{ id: string; user_message_id: string | null }, [string]>(
          `SELECT id, user_message_id FROM runs WHERE dispatch_step_id IN (
             SELECT s.id FROM steps s WHERE s.run_id IN (SELECT value FROM json_each(?)))`,
        )
        .all(list(wave))
      store.db
        .query('DELETE FROM runs WHERE id IN (SELECT value FROM json_each(?))')
        .run(list(wave))
      // 子会话轮次的发起消息是派发正文，随该轮次一并删除。
      const sent = dispatched.flatMap((r) => (r.user_message_id ? [r.user_message_id] : []))
      store.db
        .query('DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))')
        .run(list(sent))
      wave = dispatched.map((r) => r.id)
    }
    store.db
      .query(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM conversations WHERE parent_conversation_id = ?1
           UNION ALL
           SELECT c.id FROM conversations c JOIN tree t ON c.parent_conversation_id = t.id)
         DELETE FROM conversations
         WHERE id IN (SELECT id FROM tree) AND created_at >= ?2
           AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = conversations.id)`,
      )
      .run(conversationId, target.created_at)

    store.db
      .query('DELETE FROM messages WHERE conversation_id = ? AND id >= ?')
      .run(conversationId, messageId)
    store.db
      .query('DELETE FROM file_reads WHERE conversation_id = ? AND read_at >= ?')
      .run(conversationId, target.created_at)

    const manifest = store.db
      .query<{ compaction_manifest: string | null }, [string]>(
        'SELECT compaction_manifest FROM conversations WHERE id = ?',
      )
      .get(conversationId)?.compaction_manifest
    const removed = [...messages, ...runs, ...steps, ...requests]
    const stale = manifest ? removed.some((id) => manifest.includes(id)) : false
    store.db
      .query(
        `UPDATE conversations SET updated_at = ?${stale ? ', compaction_manifest = NULL' : ''} WHERE id = ?`,
      )
      .run(Date.now(), conversationId)

    pruneRequestEnvelopes(store)
    return {
      id: target.id,
      conversationId: target.conversation_id,
      role: target.role,
      content: target.content,
      attachments: readJson(target.attachments, [], 'messages.attachments'),
      origin: target.origin,
      createdAt: target.created_at,
    }
  })
}

/** 账本中各类行的 id：两位前缀、下划线、定宽的 base36 串（`core/domain/ids.ts`）。 */
const LEDGER_ID = /\b(?:ms|rn|st|rs)_[0-9a-z]+\b/g

function insertRow(store: Store, table: string, row: Row): void {
  const columns = Object.keys(row)
  store.db
    .query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    )
    .run(...columns.map((c) => row[c] as Value))
}

/**
 * 截至一条用户消息分叉：新建一条顶层会话，复制该消息及之前的全部消息、它们发起的轮次、步骤与中间资源。
 * `throughMessageId` 为 null 时复制整条会话。原会话不变。
 *
 * 复制的行使用新的 id，按原有顺序生成：消息按 id 排序、轮次按创建时刻排序，新 id 的字典序与原顺序一致。
 * 各行正文与 JSON 中出现的原 id（步骤引用的资源、续接调用引用的首次调用等）一并换成新 id。
 *
 * 不复制的内容：
 * - 请求记录（`provider_requests`）与用量账本：它们记录的是原会话已经发生的请求，复制后同一笔用量出现两次；
 * - 子会话：派发任务卡保留在历史中，其指向的子会话仍属于原会话；
 * - 压缩投影：新会话按完整历史重建，超出窗口时重新压缩。投影中引用的请求记录没有复制，沿用时其估算没有依据；
 * - 目标：目标属于提出它的那条会话。
 *
 * 会话或消息不存在时返回 null。
 */
export function forkConversation(
  store: Store,
  conversationId: ConversationId,
  throughMessageId: MessageId | null,
  title: string,
): Conversation | null {
  return store.tx(() => {
    const source = store.db
      .query<Row, [string]>('SELECT * FROM conversations WHERE id = ?')
      .get(conversationId)
    if (!source) return null

    // 分叉点之后第一条消息的时刻：没有 `user_message_id` 的轮次与文件读取记录以它为排他上界。
    let until = Number.MAX_SAFE_INTEGER
    if (throughMessageId !== null) {
      const through = store.db
        .query<{ id: string }, [string, string]>(
          'SELECT id FROM messages WHERE conversation_id = ? AND id = ?',
        )
        .get(conversationId, throughMessageId)
      if (!through) return null
      const next = store.db
        .query<{ created_at: number }, [string, string]>(
          'SELECT created_at FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id ASC LIMIT 1',
        )
        .get(conversationId, throughMessageId)
      if (next) until = next.created_at
    }
    const upper = throughMessageId ?? '￿'

    const messages = store.db
      .query<Row, [string, string]>(
        'SELECT * FROM messages WHERE conversation_id = ? AND id <= ? ORDER BY id ASC',
      )
      .all(conversationId, upper)
    const runs = store.db
      .query<Row, [string, string, number]>(
        `SELECT * FROM runs WHERE conversation_id = ?
         AND (user_message_id <= ? OR (user_message_id IS NULL AND created_at < ?))
         ORDER BY created_at ASC, id ASC`,
      )
      .all(conversationId, upper, until)
    const runIds = list(runs.map((r) => String(r.id)))
    const steps = store.db
      .query<Row, [string]>(
        'SELECT * FROM steps WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid ASC',
      )
      .all(runIds)
    const resources = store.db
      .query<Row, [string]>(
        'SELECT * FROM intermediate_resources WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid ASC',
      )
      .all(runIds)

    const forkId = newConversationId()
    const ids = new Map<string, string>()
    for (const m of messages) ids.set(String(m.id), newMessageId())
    for (const r of runs) ids.set(String(r.id), newRunId())
    for (const s of steps) ids.set(String(s.id), newStepId())
    for (const r of resources) ids.set(String(r.id), newResourceId())
    const remap = (row: Row): Row =>
      Object.fromEntries(
        Object.entries(row).map(([column, value]) => [
          column,
          typeof value === 'string' ? value.replace(LEDGER_ID, (id) => ids.get(id) ?? id) : value,
        ]),
      )
    // 附件保存在以会话 id 命名的目录中，调用方把该目录复制到新会话名下；附件路径随之改写。
    const reown = (value: Value): Value =>
      typeof value === 'string' ? value.replaceAll(conversationId, forkId) : value

    const now = Date.now()
    insertRow(store, 'conversations', {
      ...source,
      id: forkId,
      title,
      compaction_manifest: null,
      cache_generation: 0,
      source: null,
      source_ref: null,
      parent_conversation_id: null,
      external_session: null,
      archived_at: null,
      created_at: now,
      updated_at: now,
    })
    for (const m of messages) {
      insertRow(store, 'messages', {
        ...remap(m),
        conversation_id: forkId,
        attachments: reown(m.attachments ?? null),
      })
    }
    for (const r of runs) insertRow(store, 'runs', { ...remap(r), conversation_id: forkId })
    for (const s of steps) {
      const copy = remap(s)
      // 运行中途追加的用户输入（`kind='user'`）的附件在 payload 中。
      insertRow(
        store,
        'steps',
        s.kind === 'user' ? { ...copy, payload: reown(copy.payload ?? null) } : copy,
      )
    }
    for (const r of resources) insertRow(store, 'intermediate_resources', remap(r))

    store.db
      .query(
        `INSERT INTO file_reads (conversation_id, path, hash, read_at)
         SELECT ?, path, hash, read_at FROM file_reads WHERE conversation_id = ? AND read_at < ?`,
      )
      .run(forkId, conversationId, until)
    store.db
      .query(
        `INSERT INTO conversation_loaded_tools (conversation_id, tool_name, loaded_at)
         SELECT ?, tool_name, loaded_at FROM conversation_loaded_tools WHERE conversation_id = ? AND loaded_at < ?`,
      )
      .run(forkId, conversationId, until)

    return getConversation(store, forkId)
  })
}
