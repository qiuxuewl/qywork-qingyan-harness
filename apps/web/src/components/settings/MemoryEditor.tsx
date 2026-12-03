import { createResource, createSignal, Show } from 'solid-js'
import { loaded } from '../../lib/resource.ts'
import { loadMemoryEntry, type Scope, saveMemoryEntry } from '../../lib/store/index.ts'
import { DocEditor } from './DocEditor.tsx'
import { LoadState } from './LoadState.tsx'

/**
 * 一条记忆的编辑区：修改已有条目的正文，或新建一条。
 *
 * 正文从 `scope` 指定的层读取，不按优先级查找：被项目层覆盖的全局记忆同样在全局一栏中打开和修改。
 * 新建时名称由用户填写，服务端按记忆的文件名规则规范化；保存后回到列表，列表显示的是实际的键名。
 * 修改已有条目时名称不可改：键名即文件名，改名等于新建一条并保留原条目。
 */
export function MemoryEditor(props: {
  scope: Scope
  /** 要修改的条目的键名；`null` 表示新建。 */
  entry: string | null
  maxChars: number
  /** 关闭编辑区。`saved` 为真时列表需要重新读取。 */
  onClose: (saved: boolean) => void
}) {
  // 新建时来源为 null，不发起读取。
  const [stored, { refetch }] = createResource(
    () => props.entry,
    (key) => loadMemoryEntry(key, props.scope).then((r) => r.content),
  )
  const [name, setName] = createSignal('')
  /** 编辑中的正文；`null` 表示尚未修改，显示已保存的正文。 */
  const [draft, setDraft] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const original = () => (props.entry === null ? '' : (loaded(stored) ?? ''))
  const text = () => draft() ?? original()
  const key = () => props.entry ?? name().trim()

  const save = async () => {
    setBusy(true)
    try {
      await saveMemoryEntry(key(), props.scope, text())
      props.onClose(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Show
      when={props.entry === null || loaded(stored) !== undefined}
      fallback={<LoadState error={stored.error} onRetry={() => void refetch()} />}
    >
      <div class="memory-edit">
        <Show
          when={props.entry}
          fallback={
            <input
              class="memory-edit-name"
              type="text"
              aria-label="名称"
              placeholder="名称"
              maxLength={60}
              value={name()}
              onInput={(e) => setName(e.currentTarget.value)}
            />
          }
        >
          {(entry) => <span class="entry-name">{entry()}</span>}
        </Show>
        <DocEditor
          label="记忆正文"
          text={text()}
          maxChars={props.maxChars}
          dirty={text().trim() !== original().trim() && key() !== ''}
          busy={busy()}
          error={error()}
          onText={setDraft}
          onSave={() => void save()}
          onCancel={() => props.onClose(false)}
        />
      </div>
    </Show>
  )
}
