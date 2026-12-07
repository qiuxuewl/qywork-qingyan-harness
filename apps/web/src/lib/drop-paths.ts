/** 拖入输入框的文件路径写入正文的形式与位置。 */

/**
 * 一组路径在正文中的写法：多个路径以空格分隔，含空白的路径加双引号。
 * 不要改为每个路径一行：路径常写在句子中间（「把 … 移到 …」），换行会把句子断开。
 */
export function pathsText(paths: readonly string[]): string {
  return paths
    .filter((p) => p.length > 0)
    .map((p) => (/\s/.test(p) ? `"${p}"` : p))
    .join(' ')
}

/**
 * 把 `insert` 写入 `text` 的 `[start, end)`，替换其中选中的部分。写入的内容与前后的正文之间各保证一个空白：
 * 前面紧邻非空白字符时补一个空格，后面总是补一个空格，光标位于其后，可以直接继续输入。
 * `insert` 为空串时正文不变，光标位于 `start`。
 */
export function insertAt(
  text: string,
  start: number,
  end: number,
  insert: string,
): { text: string; caret: number } {
  if (!insert) return { text, caret: start }
  const before = text.slice(0, start)
  const after = text.slice(end)
  const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : ''
  const tail = /^\s/.test(after) ? '' : ' '
  const head = `${before}${lead}${insert}${tail}`
  return { text: `${head}${after}`, caret: head.length }
}
