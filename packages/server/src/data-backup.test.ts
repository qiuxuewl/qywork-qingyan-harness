/** 覆盖 `data-backup.ts`：到期判定、开关与忙态、保留份数、中断的备份的清理，以及目录名称与时刻的互换。 */

import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupName, backupTime, startDataBackup } from './data-backup.ts'

const DAY = 24 * 60 * 60 * 1000
const START = new Date(2026, 11, 7, 10, 30, 0).getTime()

const dirs: string[] = []
const open: Database[] = []
const stops: (() => void)[] = []

afterEach(async () => {
  for (const stop of stops.splice(0)) stop()
  for (const db of open.splice(0)) db.close()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** 两个 WAL 模式的库与一个备份调度；时刻、开关与忙态由返回的对象改写。 */
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'qy-data-backup-'))
  dirs.push(root)
  const databases = ['qywork.sqlite3', 'qywork_content.sqlite3'].map((name) => {
    const db = new Database(join(root, name), { create: true })
    open.push(db)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    db.exec('INSERT INTO t DEFAULT VALUES')
    return { db, name }
  })
  const state = { now: START, enabled: true, busy: false }
  const dir = join(root, 'backups')
  const backup = startDataBackup(
    {
      databases,
      dir,
      enabled: () => state.enabled,
      busy: () => state.busy,
      now: () => state.now,
    },
    // 计时器不参与：各用例直接调用 `run`。
    DAY,
  )
  stops.push(backup.stop)
  return { state, dir, run: backup.run, list: async () => (await readdir(dir)).sort() }
}

test('目录名称与时刻互换；不是备份目录的名称不计入', () => {
  expect(backupName(START)).toBe('20261207-103000')
  expect(backupTime('20261207-103000')).toBe(START)
  expect(backupTime('20261207-103000.partial')).toBeNull()
  expect(backupTime('notes')).toBeNull()
})

/** 原始失败形状：会话数据只有一份，数据库损坏或被误删时没有可恢复的副本。 */
test('第一次检查即备份；副本可以单独打开；一天之内不重复，满一天后再备份一次', async () => {
  const { state, dir, run, list } = await setup()
  expect(await run()).toBe('done')
  expect(await list()).toEqual(['20261207-103000'])
  const files = (await readdir(join(dir, '20261207-103000'))).sort()
  expect(files).toEqual(['qywork.sqlite3', 'qywork_content.sqlite3'])
  for (const file of files) {
    const copy = new Database(join(dir, '20261207-103000', file), { readonly: true })
    try {
      expect(copy.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM t').get()?.n).toBe(1)
    } finally {
      copy.close()
    }
  }

  state.now = START + DAY - 1000
  expect(await run()).toBe('skipped')
  state.now = START + DAY
  expect(await run()).toBe('done')
  expect(await list()).toEqual(['20261207-103000', '20261208-103000'])
})

test('保留最近两份；其他名称的条目不删除', async () => {
  const { state, dir, run, list } = await setup()
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'notes.txt'), 'x')
  for (const day of [0, 1, 2]) {
    state.now = START + day * DAY
    expect(await run()).toBe('done')
  }
  expect(await list()).toEqual(['20261208-103000', '20261209-103000', 'notes.txt'])
})

test('关闭或有任务在运行时不备份', async () => {
  const { state, run, list } = await setup()
  state.enabled = false
  expect(await run()).toBe('skipped')
  state.enabled = true
  state.busy = true
  expect(await run()).toBe('skipped')
  await expect(list()).rejects.toThrow()
  state.busy = false
  expect(await run()).toBe('done')
})

test('中断的备份不计为已备份，下一次备份之前删除', async () => {
  const { dir, run, list } = await setup()
  await mkdir(join(dir, '20261207-090000.partial'), { recursive: true })
  await writeFile(join(dir, '20261207-090000.partial', 'qywork.sqlite3'), 'half')
  expect(await run()).toBe('done')
  expect(await list()).toEqual(['20261207-103000'])
})
