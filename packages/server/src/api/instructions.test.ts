/**
 * 用户提示词文件接口。
 *
 * 覆盖范围：`api/instructions.ts` 的两条路由，以及 `@qywork/runtime` 的 `instructions/files.ts`
 * 经接口写入后由会话读取到的内容（`readInstructions`）。
 */

import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readInstructions } from '@qywork/runtime'
import { handleInstructionsApi } from './instructions.ts'
import type { ApiRequestDeps } from './types.ts'

const dirs: string[] = []
const homeBefore = process.env.QYWORK_HOME

afterEach(async () => {
  if (homeBefore === undefined) delete process.env.QYWORK_HOME
  else process.env.QYWORK_HOME = homeBefore
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qywork-instructions-'))
  dirs.push(dir)
  process.env.QYWORK_HOME = dir
  return dir
}

function call(path: string, init?: RequestInit): Promise<Response | null> {
  const url = new URL(`http://x${path}`)
  return handleInstructionsApi(url, new Request(url.href, init), {} as unknown as ApiRequestDeps)
}

const put = (name: string, content: unknown) =>
  call(`/api/instructions/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify({ content }),
  })

test('列表按固定顺序返回各份文件及其位置与字符上限，不存在的文件正文为空串', async () => {
  const dir = await home()
  await writeFile(join(dir, 'AGENTS.md'), '先读取再修改\n', 'utf8')
  const body = (await (await call('/api/instructions'))!.json()) as {
    dir: string
    files: { name: string; content: string; placement: string; maxChars: number }[]
  }
  expect(body.dir).toBe(dir)
  expect(body.files).toEqual([
    { name: 'SOUL.md', placement: 'system', maxChars: 20_000, content: '' },
    { name: 'AGENTS.md', placement: 'system', maxChars: 20_000, content: '先读取再修改\n' },
    { name: 'SYSTEM_PROMPT.md', placement: 'system', maxChars: 20_000, content: '' },
    { name: 'REMINDER.md', placement: 'run_start', maxChars: 1000, content: '' },
  ])
})

test('写入后文件落在全局数据目录，会话读取到同一份正文', async () => {
  const dir = await home()
  expect((await put('SOUL.md', '回答保持简短'))!.status).toBe(200)
  expect(await readFile(join(dir, 'SOUL.md'), 'utf8')).toBe('回答保持简短')
  expect(readInstructions()['SOUL.md']).toBe('回答保持简短')
  // 写入空串即清空该文件，其余文件不变。
  expect((await put('SOUL.md', ''))!.status).toBe(200)
  expect(readInstructions()).toEqual({
    'SOUL.md': '',
    'AGENTS.md': '',
    'SYSTEM_PROMPT.md': '',
    'REMINDER.md': '',
  })
})

test('清单之外的文件名、缺少正文与超过上限的正文被拒绝，不写入任何文件', async () => {
  const dir = await home()
  expect((await put('config.json', '{}'))!.status).toBe(404)
  expect((await put('../SOUL.md', 'x'))!.status).toBe(404)
  expect((await put('SOUL.md', 1))!.status).toBe(400)
  expect((await put('SOUL.md', 'x'.repeat(20_001)))!.status).toBe(422)
  // 上限按文件判定：每条消息提醒的上限小于其余各份。
  expect((await put('REMINDER.md', 'x'.repeat(1001)))!.status).toBe(422)
  expect((await put('REMINDER.md', 'x'.repeat(1000)))!.status).toBe(200)
  expect(await readFile(join(dir, 'config.json'), 'utf8').catch(() => null)).toBeNull()
  expect(await readFile(join(dir, 'SOUL.md'), 'utf8').catch(() => null)).toBeNull()
})
