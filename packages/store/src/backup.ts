/**
 * 运行中的数据库的备份：把数据库文件复制为一份可以单独打开的副本。
 *
 * 复制期间主文件不得变化。WAL 模式下已提交的写入先进入 -wal 文件，由检查点写回主文件；有连接持有
 * 「只读取主文件」的读事务时，检查点不写回任何内容。因此先执行一次截断检查点（-wal 清空，主文件包含全部
 * 已提交的内容），随即以另一个只读连接开启读事务并持有到复制结束：其间的写入留在 -wal 中，主文件不变，
 * 复制所得是检查点时刻的完整内容。
 *
 * 不要改用 `VACUUM INTO`：它在调用线程上同步执行，数百 MB 的库耗时数秒，期间服务不响应任何请求。
 * 文件复制在线程池中进行，不阻塞事件循环。
 */

import { Database } from 'bun:sqlite'
import { statSync } from 'node:fs'
import { copyFile, rename } from 'node:fs/promises'

export interface BackupTarget {
  /** 待备份的库的读写连接，检查点经它执行。 */
  db: Database
  /** 副本的路径，所在目录须已存在。 */
  to: string
}

/**
 * 备份一组数据库，全部写入后返回 true。各库的检查点与读事务在同一个同步段中完成，副本取自同一时刻，
 * 库之间的引用因此一致。
 *
 * 返回 false 时没有写入任何副本：某个库的检查点未能清空 -wal（另一个进程持有读事务），或清空之后、
 * 读事务开始之前另一个进程写入了该库。两种情况下读事务都不是「只读取主文件」，无法保证复制期间主文件不变。
 */
export async function backupDatabases(targets: readonly BackupTarget[]): Promise<boolean> {
  const readers: Database[] = []
  try {
    for (const { db } of targets) {
      const checkpoint = db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()
      if (checkpoint?.busy !== 0) return false
      const reader = new Database(db.filename, { readonly: true })
      readers.push(reader)
      // 读事务在第一次读取时才取得快照，只执行 BEGIN 不持有任何锁。
      reader.exec('BEGIN')
      reader.query('SELECT 1 FROM sqlite_master LIMIT 1').get()
      if (statSync(`${db.filename}-wal`, { throwIfNoEntry: false })?.size) return false
    }
    for (const { db, to } of targets) {
      // 先写入临时名称再改名：复制中断时不留下名称完整而内容不全的副本。
      const partial = `${to}.partial`
      await copyFile(db.filename, partial)
      await rename(partial, to)
    }
    return true
  } finally {
    for (const reader of readers) reader.close()
  }
}
