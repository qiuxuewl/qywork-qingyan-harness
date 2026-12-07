import { describe, expect, test } from 'bun:test'
import { formatHeaders, parseHeaders } from './provider-headers.ts'

describe('接口请求头的文本表示', () => {
  test('一行一条，名称与值之间用冒号分隔', () => {
    expect(formatHeaders({ 'user-agent': 'codex_cli_rs/0.20.0', 'x-trace': 'a' })).toBe(
      'user-agent: codex_cli_rs/0.20.0\nx-trace: a',
    )
    expect(formatHeaders(undefined)).toBe('')
    expect(formatHeaders({})).toBe('')
  })

  test('值中的冒号不需要转义：只按第一个冒号拆分', () => {
    expect(parseHeaders('user-agent: Mozilla/5.0 (X11; Linux) Gecko:20100101')).toEqual({
      headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux) Gecko:20100101' },
    })
  })

  test('空行忽略，名称与值两侧空白去掉', () => {
    expect(parseHeaders('\n  user-agent :  codex_cli_rs/0.20.0  \n\n')).toEqual({
      headers: { 'user-agent': 'codex_cli_rs/0.20.0' },
    })
  })

  test('往返一致', () => {
    const headers = { 'user-agent': 'claude-cli/1.0.60 (external, cli)', 'x-a': 'b' }
    expect(parseHeaders(formatHeaders(headers))).toEqual({ headers })
  })

  test('缺少冒号、名称为空、值为空都报错，并指明行号', () => {
    expect(parseHeaders('user-agent codex')).toEqual({
      error: '第 1 行缺少「名称: 值」中的冒号',
    })
    expect(parseHeaders('\n: x')).toEqual({ error: '第 2 行的名称为空' })
    expect(parseHeaders('user-agent:')).toEqual({ error: '第 1 行「user-agent」的值为空' })
  })

  test('同名请求头不区分大小写，后写的覆盖先写的', () => {
    expect(parseHeaders('User-Agent: a\nuser-agent: b')).toEqual({ headers: { 'user-agent': 'b' } })
  })
})
