/** 覆盖 `drop-paths.ts`：拖入的路径在正文中的写法，以及写入光标处时与前后正文的间隔。 */

import { expect, test } from 'bun:test'
import { insertAt, pathsText } from './drop-paths.ts'

test('多个路径以空格分隔，含空白的路径加双引号，空串不写入', () => {
  expect(pathsText(['D:\\work\\a.txt'])).toBe('D:\\work\\a.txt')
  expect(pathsText(['D:\\my docs\\a.txt', 'D:\\b', ''])).toBe('"D:\\my docs\\a.txt" D:\\b')
  expect(pathsText([])).toBe('')
})

test('空正文：写入路径并在其后留一个空格，光标位于空格之后', () => {
  expect(insertAt('', 0, 0, 'D:\\a.txt')).toEqual({ text: 'D:\\a.txt ', caret: 9 })
})

test('写入句子中间：前面紧邻文字时补一个空格，后面已有空白时不再补', () => {
  const text = '把 移到备份目录'
  // 光标在「把」与空格之间。
  expect(insertAt(text, 1, 1, 'D:\\a.txt')).toEqual({
    text: '把 D:\\a.txt 移到备份目录',
    caret: 10,
  })
  // 光标在末尾。
  expect(insertAt('读取', 2, 2, 'D:\\a.txt')).toEqual({ text: '读取 D:\\a.txt ', caret: 12 })
  // 前面是换行时不补空格。
  expect(insertAt('第一行\n', 4, 4, 'D:\\a.txt')).toEqual({ text: '第一行\nD:\\a.txt ', caret: 13 })
})

test('有选中的文字时替换选中的部分；没有可写入的内容时正文不变', () => {
  expect(insertAt('读取 旧路径 的内容', 3, 6, 'D:\\a.txt')).toEqual({
    text: '读取 D:\\a.txt 的内容',
    caret: 11,
  })
  expect(insertAt('读取', 1, 1, '')).toEqual({ text: '读取', caret: 1 })
})
