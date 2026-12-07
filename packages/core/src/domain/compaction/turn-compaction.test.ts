/**
 * 覆盖 `domain/compaction/turn-compaction.ts`：按执行轮数压缩的轮数的默认值、范围步长、
 * 取值解析与配置合法性判定。
 */

import { describe, expect, test } from 'bun:test'
import {
  isTurnCompactionEvery,
  TURN_COMPACTION_EVERY_DEFAULT,
  TURN_COMPACTION_EVERY_MAX,
  TURN_COMPACTION_EVERY_MIN,
  TURN_COMPACTION_EVERY_STEP,
  turnCompactionEveryOf,
  turnCompactionEveryProblems,
} from './turn-compaction.ts'

describe('按执行轮数压缩的轮数', () => {
  test('默认为 100 轮，缺省返回默认值，配置值原样返回', () => {
    expect(TURN_COMPACTION_EVERY_DEFAULT).toBe(100)
    expect(turnCompactionEveryOf(undefined)).toBe(100)
    expect(turnCompactionEveryOf(60)).toBe(60)
  })

  test('缺省与 20 至 500 之间 10 的倍数合法', () => {
    expect(turnCompactionEveryProblems(undefined)).toEqual([])
    for (
      let v = TURN_COMPACTION_EVERY_MIN;
      v <= TURN_COMPACTION_EVERY_MAX;
      v += TURN_COMPACTION_EVERY_STEP
    ) {
      expect(isTurnCompactionEvery(v)).toBe(true)
      expect(turnCompactionEveryProblems(v)).toEqual([])
    }
  })

  test('越界、非步长倍数、小数、字符串与 null 均不合法', () => {
    expect(turnCompactionEveryProblems(10)[0]).toBe(
      'turnCompactionEvery 必须是 20 至 500 之间 10 的倍数的整数，当前为 10',
    )
    expect(turnCompactionEveryProblems(510)).toHaveLength(1)
    expect(turnCompactionEveryProblems(55)).toHaveLength(1)
    expect(turnCompactionEveryProblems(100.5)).toHaveLength(1)
    expect(turnCompactionEveryProblems('100')[0]).toContain('当前为 "100"')
    expect(turnCompactionEveryProblems(null)).toHaveLength(1)
  })
})
