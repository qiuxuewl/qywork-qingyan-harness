import { Show } from 'solid-js'

/**
 * 一份文本的编辑区：多行输入框、字符数与保存按钮。「提示词」页与「记忆」页共用。
 *
 * 受控组件，不持有正文：「提示词」页切换文件时草稿保留在页面一侧，由本组件持有时切换即丢失。
 * 输入框高度固定，正文超出时在框内滚动：随正文增高时，下方保存按钮的位置随之移动（B9）。
 * 超过字符上限时保存按钮不可用，字符数改为警示色；判定仍由服务端在写入时完成。
 */
export function DocEditor(props: {
  /** 输入框的名称，供读屏与测试定位。 */
  label: string
  text: string
  maxChars: number
  /** 与已保存的正文不同。相同时保存按钮不可用。 */
  dirty: boolean
  busy: boolean
  error: string | null
  onText: (text: string) => void
  onSave: () => void
  /** 提供时显示「取消」。 */
  onCancel?: () => void
}) {
  const over = () => props.text.length > props.maxChars
  return (
    <div class="doc-editor">
      <textarea
        class="doc-area"
        aria-label={props.label}
        spellcheck={false}
        value={props.text}
        onInput={(e) => props.onText(e.currentTarget.value)}
      />
      <div class="doc-foot">
        <span class="doc-count" classList={{ bad: over() }}>
          {props.text.length} / {props.maxChars}
        </span>
        <Show when={props.error}>{(msg) => <span class="doc-error">{msg()}</span>}</Show>
        <div class="doc-actions">
          <Show when={props.onCancel} keyed>
            {(cancel) => (
              <button class="btn-ghost sm" type="button" onClick={() => cancel()}>
                取消
              </button>
            )}
          </Show>
          <button
            class="btn-primary sm"
            type="button"
            disabled={!props.dirty || props.busy || over()}
            onClick={() => props.onSave()}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  )
}
