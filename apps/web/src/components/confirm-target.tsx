import { createSignal, type JSX } from 'solid-js'
import { ConfirmDialog } from './ConfirmDialog.tsx'

/**
 * 需要确认的单项操作（删除、卸载）：`ask` 记录操作的对象并打开确认框，确认后以该对象调用 `run`。
 *
 * 标题由对象生成，写明操作的是哪一项：列表中各行的按钮外观相同，只写「删除？」时无法核对点击的是否为目标行。
 * 对象保存在本函数中，不占用调用方组件的状态；`Dialog` 由调用方放在组件的 JSX 中，每个调用方放一次。
 */
export function createConfirm<T>(opts: {
  title: (target: T) => string
  message?: (target: T) => string | undefined
  confirmLabel: string
  run: (target: T) => void
}): { ask: (target: T) => void; Dialog: () => JSX.Element } {
  const [target, setTarget] = createSignal<{ value: T } | null>(null)
  const Dialog = () => (
    <ConfirmDialog
      open={target() !== null}
      title={target() ? opts.title(target()!.value) : ''}
      message={target() ? opts.message?.(target()!.value) : undefined}
      confirmLabel={opts.confirmLabel}
      danger
      onConfirm={() => {
        const current = target()
        setTarget(null)
        if (current) opts.run(current.value)
      }}
      onCancel={() => setTarget(null)}
    />
  )
  return { ask: (value) => setTarget({ value }), Dialog }
}
