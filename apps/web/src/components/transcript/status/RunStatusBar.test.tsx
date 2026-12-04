/**
 * 覆盖 `RunStatusBar.tsx` 的活动指示：只在运行中渲染，位于各项读数之后、当前动作之前。
 * 原始失败形状：运行中只有每秒变化一次的耗时，当前动作长时间不变时无法判断是否仍在执行。
 *
 * 测试 DOM 在本文件内注册，结束后注销，理由同 `settings/LoadState.test.tsx`。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function mount(running: boolean) {
  const { render } = await import('solid-js/web')
  const { RunStatusBar } = await import('./RunStatusBar.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <RunStatusBar
        usage={null}
        stopReason={running ? null : 'completed'}
        elapsed={12}
        running={running}
        {...(running ? { liveNote: '正在执行…' } : {})}
      />
    ),
    host as unknown as HTMLElement,
  )
  return {
    host,
    close: () => {
      dispose()
      host.remove()
    },
  }
}

test('运行中显示三个圆点的活动指示，排在当前动作之前', async () => {
  const view = await mount(true)
  const activity = view.host.querySelector('.run-activity')
  expect(activity?.children).toHaveLength(3)
  expect(activity?.getAttribute('aria-hidden')).toBe('true')
  expect(activity?.previousElementSibling?.classList.contains('run-metric')).toBe(true)
  expect(activity?.nextElementSibling?.textContent).toBe('正在执行…')
  view.close()
})

test('执行完毕后没有活动指示', async () => {
  const view = await mount(false)
  expect(view.host.querySelector('.run-strip.done')).not.toBeNull()
  expect(view.host.querySelector('.run-activity')).toBeNull()
  view.close()
})
