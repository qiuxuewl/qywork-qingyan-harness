/**
 * 会话历史的整体修改：撤回到一条用户消息之前。
 *
 * 以用户消息为界：一条用户消息连同它发起的轮次（`runs.user_message_id`）是一个完整的单位，
 * 不在一轮的中间截断。没有 `user_message_id` 的轮次（手动压缩）按发生时间归入相邻的两条消息之间。
 *
 * 调用方必须先确认会话没有运行中的轮次：撤回读取并改写 `runs` 与 `steps`，运行中的轮次仍在向这些行写入。
 * 截至一条用户消息的分支由调用方先复制整棵会话树（`fork/conversation.ts`），再对副本调用本函数。
 */

import type { ConversationId, Message, MessageId } from '@qywork/core'
import { readJson, type Store } from '../db.ts'
import { pruneRequestEnvelopes } from '../monitor/envelopes.ts'
import type { MessageRow } from '../rows.ts'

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
