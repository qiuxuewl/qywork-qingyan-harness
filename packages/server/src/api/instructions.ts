/**
 * 用户提示词文件的读写接口。
 *
 * 文件清单、所在目录与字符上限都取自 `@qywork/runtime`（`instructions/files.ts`），与会话装配系统提示词时
 * 读取的是同一组文件：此处另行列举时，设置页保存的文件与模型收到的文件可能不是同一份。
 *
 * 路径参数只接受清单中的文件名，不拼接其他名称。
 */

import {
  INSTRUCTION_FILES,
  INSTRUCTION_MAX_CHARS,
  instructionsDir,
  isInstructionFile,
  readInstructions,
  writeInstruction,
} from '@qywork/runtime'
import type { ApiHandler } from './types.ts'
import { json } from './types.ts'

const PREFIX = '/api/instructions/'

export const handleInstructionsApi: ApiHandler = async (url, req) => {
  const p = url.pathname

  if (p === '/api/instructions' && req.method === 'GET') {
    const texts = readInstructions()
    return json({
      dir: instructionsDir(),
      maxChars: INSTRUCTION_MAX_CHARS,
      files: INSTRUCTION_FILES.map((name) => ({ name, content: texts[name] })),
    })
  }

  if (p.startsWith(PREFIX) && req.method === 'PUT') {
    const name = decodeURIComponent(p.slice(PREFIX.length))
    if (!isInstructionFile(name)) {
      return json({ error: 'not found', message: '没有这份提示词文件' }, 404)
    }
    const body = (await req.json().catch(() => null)) as { content?: unknown } | null
    if (typeof body?.content !== 'string') {
      return json({ error: 'bad request', message: '请求体缺少 content 字段' }, 400)
    }
    // 校验先于落盘：超过上限时 `writeInstruction` 不写入任何内容。
    const saved = writeInstruction(name, body.content)
    return saved.ok ? json({ ok: true }) : json({ error: 'invalid', message: saved.message }, 422)
  }

  return null
}
