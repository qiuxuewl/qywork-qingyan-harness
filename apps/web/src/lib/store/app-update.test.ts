/** 覆盖 `store/app-update.ts` 的 `observeAppUpdate`：按更新模式决定是否持续读取外壳的更新状态。 */

import { afterEach, expect, test } from 'bun:test'
import type { UpdateSnapshot } from '@qywork/core'
import { appUpdate, observeAppUpdate } from './app-update.ts'

const g = globalThis as Record<string, unknown>

afterEach(() => {
  delete g.__TAURI_INTERNALS__
})

/** 以主窗口的身份接入外壳；`status` 的每次读取返回 `snapshot` 并计数。 */
function shell(snapshot: UpdateSnapshot): { calls: () => number } {
  let calls = 0
  g.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    transformCallback: () => 0,
    invoke: async (cmd: string, args?: { action?: string }) => {
      if (cmd !== 'app_update' || args?.action !== 'status') throw new Error(`未替换的命令：${cmd}`)
      calls++
      return snapshot
    },
  }
  return { calls: () => calls }
}

const SNAPSHOT: UpdateSnapshot = {
  mode: 'manual',
  currentVersion: '0.4.7',
  stage: 'idle',
  version: null,
  notes: '',
  progress: null,
  checkedAt: null,
  error: null,
  retry: 'check',
}

async function until(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 2000
  while (!done() && performance.now() < deadline) await Bun.sleep(5)
  expect(done()).toBe(true)
}

/** 原始失败形状：手动更新模式下外壳的更新状态不随时间变化，界面仍每秒读取一次。 */
test('手动更新模式：读取到一次状态后不再读取', async () => {
  const { calls } = shell(SNAPSHOT)
  const stop = observeAppUpdate(5)
  try {
    await until(() => appUpdate()?.mode === 'manual')
    await Bun.sleep(60)
    expect(calls()).toBe(1)
  } finally {
    stop()
  }
})

test('应用内更新模式：按间隔继续读取，停止后不再读取', async () => {
  const { calls } = shell({ ...SNAPSHOT, mode: 'installed' })
  const stop = observeAppUpdate(5)
  await until(() => calls() >= 3)
  stop()
  // 停止时可能有一次读取已发出，等它返回后再取基准。
  await Bun.sleep(20)
  const seen = calls()
  await Bun.sleep(60)
  expect(calls()).toBe(seen)
})
