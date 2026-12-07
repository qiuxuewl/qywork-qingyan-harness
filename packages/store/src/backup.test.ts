/** 覆盖 `backup.ts` 的 `backupDatabases`：副本是检查点时刻的完整内容，复制期间的写入不进入主文件。 */

import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupDatabases } from './backup.ts'

const dirs: string[] = []
const open: Database[] = []

afterEach(async () => {
  for (const db of open.splice(0)) db.close()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qy-backup-'))
  dirs.push(dir)
  return dir
}

/** WAL 模式的库，表 `t` 中有 `rows` 行。 */
function seeded(path: string, rows: number): Database {
  const db = new Database(path, { create: true })
  open.push(db)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT NOT NULL)')
  insert(db, rows)
  return db
}

function insert(db: Database, rows: number): void {
  const add = db.query('INSERT INTO t (body) VALUES (?)')
  db.transaction(() => {
    for (let i = 0; i < rows; i++) add.run('x'.repeat(200))
  })()
}

function count(path: string): number {
  const db = new Database(path, { readonly: true })
  try {
    expect(db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()).toEqual({
      integrity_check: 'ok',
    })
    return db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM t').get()?.n ?? -1
  } finally {
    db.close()
  }
}

const passive = (db: Database) =>
  db
    .query<{ busy: number; log: number; checkpointed: number }, []>(
      'PRAGMA wal_checkpoint(PASSIVE)',
    )
    .get()

/**
 * 原始失败形状：直接复制运行中的库，复制期间检查点把 -wal 中的页写回主文件，副本的前半取自写回之前、
 * 后半取自写回之后，打开时报告损坏。
 */
test('复制期间的写入留在 -wal 中，检查点不写回主文件；副本是开始时刻的完整内容', async () => {
  const dir = await tempDir()
  const db = seeded(join(dir, 'a.sqlite3'), 500)
  const to = join(dir, 'a.backup.sqlite3')

  const pending = backupDatabases([{ db, to }])
  // 此处位于复制期间：`backupDatabases` 的同步段已结束，读事务已开始。
  insert(db, 300)
  const during = passive(db)
  expect(during?.log).toBeGreaterThan(0)
  expect(during?.checkpointed).toBe(0)

  expect(await pending).toBe(true)
  expect(count(to)).toBe(500)
  expect(existsSync(`${to}.partial`)).toBe(false)
  // 读事务结束后检查点恢复，原库包含全部写入。
  const after = passive(db)
  expect(after?.checkpointed).toBe(after?.log)
  expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM t').get()?.n).toBe(800)
})

test('多个库的副本取自同一时刻', async () => {
  const dir = await tempDir()
  const a = seeded(join(dir, 'a.sqlite3'), 10)
  const b = seeded(join(dir, 'b.sqlite3'), 20)
  const pending = backupDatabases([
    { db: a, to: join(dir, 'a.backup') },
    { db: b, to: join(dir, 'b.backup') },
  ])
  insert(a, 5)
  insert(b, 5)
  expect(await pending).toBe(true)
  expect(count(join(dir, 'a.backup'))).toBe(10)
  expect(count(join(dir, 'b.backup'))).toBe(20)
})

test('另一个连接持有读事务、检查点无法清空 -wal 时不写入副本', async () => {
  const dir = await tempDir()
  const path = join(dir, 'a.sqlite3')
  const db = seeded(path, 50)
  db.exec('PRAGMA busy_timeout = 50')
  const other = new Database(path, { readonly: true })
  open.push(other)
  other.exec('BEGIN')
  other.query('SELECT COUNT(*) FROM t').get()
  // 读事务开始之后的写入：截断检查点须等待该读事务结束。
  insert(db, 10)

  const to = join(dir, 'a.backup')
  expect(await backupDatabases([{ db, to }])).toBe(false)
  expect(existsSync(to)).toBe(false)
  expect(existsSync(`${to}.partial`)).toBe(false)
})
