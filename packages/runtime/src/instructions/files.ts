/**
 * 用户编写的提示词文件：位于全局数据目录，正文追加在内置系统提示词之后。
 *
 * - 文件的名称与顺序只在 `INSTRUCTION_FILES` 定义，接口、设置页与系统提示词都从此处读取。
 * - 每轮开始时读取一次（`session/turn/drive.ts` 的 `makeLoop`），修改后从下一轮起生效；一轮之内系统提示词不变。
 * - 文件不存在与正文为空含义相同：不追加该段。全部为空时系统提示词与没有这些文件时逐字节相同，提示缓存不受影响。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { globalScopeRoot } from '@qywork/agent'

/** 按此顺序显示在设置页，也按此顺序写入系统提示词。 */
export const INSTRUCTION_FILES = ['SOUL.md', 'AGENTS.md', 'SYSTEM_PROMPT.md'] as const

export type InstructionFile = (typeof INSTRUCTION_FILES)[number]

/** 单份文件的字符上限。正文随每次请求发送，上限用于拦截误粘贴的大段内容；写入接口超过时拒绝，不截断。 */
export const INSTRUCTION_MAX_CHARS = 20_000

export function isInstructionFile(name: string): name is InstructionFile {
  return (INSTRUCTION_FILES as readonly string[]).includes(name)
}

/** 这些文件所在的目录，即全局数据目录。 */
export function instructionsDir(): string {
  return globalScopeRoot()
}

/**
 * 读取全部文件的正文，文件不存在时为空串。
 * 同步读取：`makeLoop` 是同步函数，设置接口与它共用本函数，两处读取到的内容相同。
 */
export function readInstructions(): Record<InstructionFile, string> {
  const dir = instructionsDir()
  const out = {} as Record<InstructionFile, string>
  for (const file of INSTRUCTION_FILES) {
    try {
      out[file] = readFileSync(join(dir, file), 'utf8')
    } catch {
      out[file] = ''
    }
  }
  return out
}

/** 写入一份文件，正文为空串时即清空。超过字符上限时不写入，返回原因；上限只在此处判定。 */
export function writeInstruction(
  file: InstructionFile,
  content: string,
): { ok: true } | { ok: false; message: string } {
  if (content.length > INSTRUCTION_MAX_CHARS) {
    return {
      ok: false,
      message: `最多 ${INSTRUCTION_MAX_CHARS} 个字符，当前 ${content.length}`,
    }
  }
  const dir = instructionsDir()
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), content, 'utf8')
  return { ok: true }
}

/**
 * 重申的间隔（token）：上下文占用每跨过它的一个整数倍，正文在上下文末尾重申一次（`instructionsReminder`）。
 * 重申的正文留在历史中，间隔越小占用越多：三份文件共约五千 token 时，该间隔下重申约占新增内容的八分之一。
 */
export const INSTRUCTION_REMINDER_TOKENS = 40_000

/** 各文件的正文块；没有正文的文件不出现。每份正文放在带文件名的标签中：正文是用户编写的 markdown，可能自带各级标题，用标题分隔时无法区分分隔用的标题与正文的标题。 */
function instructionBlocks(texts: Record<InstructionFile, string>): string[] {
  return INSTRUCTION_FILES.flatMap((file) => {
    const body = texts[file].trim()
    return body ? [`<instructions file="${file}">\n${body}\n</instructions>`] : []
  })
}

/** 追加到系统提示词的段落；全部文件都没有正文时为空串。 */
export function instructionsPrompt(texts: Record<InstructionFile, string>): string {
  const blocks = instructionBlocks(texts)
  if (!blocks.length) return ''
  return `## 用户提示词\n\n以下内容由用户在设置中编写。与上文不一致时，以这里的内容为准。\n\n${blocks.join('\n\n')}`
}

/**
 * 在上下文末尾重申的正文；全部文件都没有正文时为空串。
 *
 * 系统提示词位于上下文开头，只出现一次。上下文较长时模型对其中内容的遵循程度下降，因此按
 * `INSTRUCTION_REMINDER_TOKENS` 的间隔把同一份正文作为执行事实追加到末尾（`agent` 的 `LoopDeps.reminder`）。
 * 正文与系统提示词中的一节相同，不另写摘要：摘要是第二份内容，与原文不一致时模型无从判断以哪一份为准。
 */
export function instructionsReminder(texts: Record<InstructionFile, string>): string {
  const blocks = instructionBlocks(texts)
  if (!blocks.length) return ''
  return `重申用户提示词，内容与系统提示词中的「用户提示词」一节相同。此后的工作继续按以下内容执行：\n\n${blocks.join('\n\n')}`
}
