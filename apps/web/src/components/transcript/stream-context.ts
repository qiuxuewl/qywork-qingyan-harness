import { createContext } from 'solid-js'

/**
 * 所在的会话流是否为主会话。由 `ConversationStream` 提供，行组件据此决定是否显示只属于主会话的操作
 * （撤回、分叉）：右侧面板中的子会话使用同一组行组件，它的历史由派发它的会话决定。
 *
 * 单独成文件：`Transcript.tsx` 经 `TranscriptRows.tsx` 引入各行组件，行组件再从 `Transcript.tsx` 引入时构成循环引用。
 */
export const MainStream = createContext(false)
