/** 覆盖 `effort-declare.ts`：候选档位的判定，以及模型库覆盖中档位声明的写入与删除。 */
import { describe, expect, test } from 'bun:test'
import type { ProbeResult, RedactedConfig } from '../../lib/store/index.ts'
import {
  declaresEffort,
  effortCandidate,
  overrideKey,
  withDeclaredEffort,
  withoutDeclaredEffort,
} from './effort-declare.ts'

const outcome = (patch: Partial<ProbeResult['outcome']>): ProbeResult['outcome'] => ({
  effortSource: 'probe',
  reachable: true,
  untested: [],
  inconclusive: ['effort'],
  effortLevels: ['low', 'high', 'max'],
  thinking: 'reasoning_effort',
  thinkingObserved: true,
  probes: [],
  ...patch,
})

const KEY = overrideKey('custom-model', 'openai_chat_completions')
const base: RedactedConfig = {
  providers: { server: { kind: 'openai_chat_completions', models: { 'custom-model': {} } } },
} as unknown as RedactedConfig

describe('候选档位', () => {
  test('接口接受了档位但结论未确认时，给出被接受的档位与参数格式', () => {
    expect(effortCandidate(outcome({}))).toEqual({
      thinking: 'reasoning_effort',
      effortLevels: ['low', 'high', 'max'],
    })
  })

  test('检测已确认、连接失败、没有被接受的档位或没有参数格式时没有候选', () => {
    expect(effortCandidate(outcome({ inconclusive: [] }))).toBeNull()
    expect(effortCandidate(outcome({ reachable: false }))).toBeNull()
    expect(effortCandidate(outcome({ effortLevels: [] }))).toBeNull()
    const { thinking: _thinking, ...rest } = outcome({})
    expect(effortCandidate(rest)).toBeNull()
  })
})

describe('模型库覆盖中的档位声明', () => {
  test('写入档位与参数格式，保留该条目的其他字段与其他条目', () => {
    const cur = { ...base, catalog: { [KEY]: { base: 'known' }, 'other|x': { base: 'y' } } }
    const next = withDeclaredEffort(cur, KEY, {
      thinking: 'reasoning_effort',
      effortLevels: ['low', 'max'],
    })
    expect(next.catalog).toEqual({
      [KEY]: { base: 'known', thinking: 'reasoning_effort', effortLevels: ['low', 'max'] },
      'other|x': { base: 'y' },
    })
    expect(declaresEffort(next, KEY)).toBe(true)
    expect(declaresEffort(cur, KEY)).toBe(false)
  })

  test('删除声明后保留条目的其他字段；条目与覆盖为空时一并删除', () => {
    const declared = withDeclaredEffort(base, KEY, {
      thinking: 'reasoning_effort',
      effortLevels: ['low'],
    })
    expect('catalog' in withoutDeclaredEffort(declared, KEY)).toBe(false)

    const kept = withoutDeclaredEffort(
      {
        ...base,
        catalog: { [KEY]: { base: 'known', thinking: 'reasoning_effort', effortLevels: ['low'] } },
      },
      KEY,
    )
    expect(kept.catalog).toEqual({ [KEY]: { base: 'known' } })
    expect(withoutDeclaredEffort(base, KEY)).toBe(base)
  })
})
