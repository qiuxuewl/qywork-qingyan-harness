/**
 * 覆盖范围：`SettingsEntry.tsx` 与 `square/SquareEntry.tsx` 在账号状态尚未取得时的显示。
 * 取得之后的各状态由 `account/account.test.tsx` 与 `square/square.test.tsx` 覆盖；那两个文件在每个用例之前
 * 读取一次账号状态，无法构造「尚未取得」，因此单独成文件，且本文件不读取账号状态。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

/** 原始失败形状：未配置云端服务的安装每次启动都先显示「账号」与「创作广场」，账号状态读取完成后两者消失。 */
test('账号状态尚未取得时不显示账号按钮与创作广场入口，底部一行是整行的「系统设置」', async () => {
  const { render } = await import('solid-js/web')
  const { cloudState } = await import('../lib/store/cloud.ts')
  const { SettingsEntry } = await import('./SettingsEntry.tsx')
  const { SquareEntry } = await import('./square/SquareEntry.tsx')
  expect(cloudState()).toBeNull()

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ul>
        <SquareEntry />
        <SettingsEntry />
      </ul>
    ),
    host,
  )
  try {
    expect(host.querySelector('.foot-account')).toBeNull()
    expect(host.querySelector('.foot-row')).toBeNull()
    const labels = [...host.querySelectorAll('button')].map((b) => b.textContent?.trim())
    expect(labels).toEqual(['系统设置'])
  } finally {
    dispose()
    host.remove()
  }
})
