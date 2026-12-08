/**
 * 覆盖范围：`provider-edit.ts` 的 `withProviderPatch`、`carryBase`、`withoutCalibration`、`withoutUnusedOverrides`，
 * 以及 `pulled.ts` 的 `refreshPulled` 在型号协议改变时的连带修改。
 */

import { describe, expect, test } from 'bun:test'
import type { RedactedConfig } from '../../lib/store/index.ts'
import { withoutUnusedOverrides, withProviderPatch } from './provider-edit.ts'
import { refreshPulled } from './pulled.ts'

const config = (): RedactedConfig =>
  ({
    providers: {
      relay: {
        kind: 'openai_chat_completions',
        baseUrl: 'https://relay.example/v1',
        hasApiKey: true,
        models: {
          'claude-opus-5-custom': {
            transport: { effort: false, toolCalls: { ok: true } as never },
          },
          'pinned-model': { kind: 'openai_responses', transport: { effort: false } },
        },
      },
    },
    catalog: {
      'claude-opus-5-custom|openai_chat_completions': { base: 'claude-opus-5', contextWindow: 9 },
    },
  }) as unknown as RedactedConfig

describe('修改接口的协议或地址', () => {
  /** 原始失败形状：改换协议后自定义名称的型号失去对应型号，窗口与单价按未收录型号计算，推理等级消失。 */
  test('协议改变：对应型号复制到新协议的键下，其余覆盖字段不复制；原键保留', () => {
    const next = withProviderPatch(config(), 'relay', { kind: 'anthropic_messages' })!
    expect(next.catalog?.['claude-opus-5-custom|anthropic_messages']).toEqual({
      base: 'claude-opus-5',
    })
    expect(next.catalog?.['claude-opus-5-custom|openai_chat_completions']).toEqual({
      base: 'claude-opus-5',
      contextWindow: 9,
    })
    // 单独声明了协议的型号不随接口的协议改变：检测结论保留，不复制对应型号。
    expect(next.providers.relay?.models['pinned-model']?.transport).toEqual({ effort: false })
  })

  /** 原始失败形状：经旧地址检测为「不传思考参数」后换到官方地址，推理等级仍被隐藏。 */
  test('地址改变：删除全部型号的思考参数检测结论，保留工具调用的检测记录', () => {
    const next = withProviderPatch(config(), 'relay', { baseUrl: 'https://api.example.com/v1' })!
    expect(next.providers.relay?.models['claude-opus-5-custom']?.transport).toEqual({
      toolCalls: { ok: true } as never,
    })
    expect(next.providers.relay?.models['pinned-model']?.transport).toBeUndefined()
    expect(next.catalog).toEqual(config().catalog)
  })

  test('其他字段改变时不修改型号与模型库覆盖', () => {
    const cur = config()
    const next = withProviderPatch(cur, 'relay', { hasApiKey: false })!
    expect(next.providers.relay?.models).toEqual(cur.providers.relay!.models)
    expect(next.catalog).toBe(cur.catalog)
    expect(withProviderPatch(cur, '不存在', { kind: 'anthropic_messages' })).toBeNull()
  })
})

/** 原始失败形状：从接口中删除一个目录未收录的型号后，模型库的「自定义」中仍列出它，而模型库没有删除入口。 */
describe('型号删除后清理模型库覆盖', () => {
  /** 型号已从接口中删除之后的配置：`gone` 的覆盖在两个协议下各有一条，`shared` 仍有接口使用。 */
  const after = (): RedactedConfig =>
    ({
      providers: {
        relay: { kind: 'openai_chat_completions', hasApiKey: true, models: { shared: {} } },
        other: {
          kind: 'openai_chat_completions',
          hasApiKey: true,
          models: { kept: { kind: 'openai_responses' } },
        },
      },
      catalog: {
        'gone|openai_chat_completions': { contextWindow: 1 },
        'gone|openai_responses': { base: 'claude-opus-5' },
        'shared|openai_chat_completions': { contextWindow: 2 },
        'kept|openai_responses': { contextWindow: 3 },
        'kept|openai_chat_completions': { contextWindow: 4 },
        'claude-opus-5|anthropic_messages': { contextWindow: 5 },
        'synced|openai_chat_completions': { cloud: true },
      },
    }) as unknown as RedactedConfig
  const builtin = new Set(['claude-opus-5'])

  test('删除不再有接口使用的覆盖；仍被使用的键、目录已收录的型号与云端条目保留', () => {
    const next = withoutUnusedOverrides(
      after(),
      ['gone', 'shared', 'kept', 'claude-opus-5', 'synced'],
      builtin,
    )
    expect(Object.keys(next.catalog ?? {})).toEqual([
      'shared|openai_chat_completions',
      // 型号单独声明了协议：以该协议索引的键保留，接口协议下的键不再有型号使用。
      'kept|openai_responses',
      'claude-opus-5|anthropic_messages',
      'synced|openai_chat_completions',
    ])
  })

  test('只处理被删除的型号；模型目录尚未读取时不删除', () => {
    const base = after()
    expect(withoutUnusedOverrides(base, ['shared'], builtin)).toBe(base)
    expect(withoutUnusedOverrides(base, ['gone'], null)).toBe(base)
  })

  test('最后一条覆盖删除后保留空的 catalog：省略时服务端沿用已保存的覆盖', () => {
    const only = { ...after(), catalog: { 'gone|openai_chat_completions': { contextWindow: 1 } } }
    expect(withoutUnusedOverrides(only, ['gone'], builtin).catalog).toEqual({})
  })
})

describe('拉取刷新型号的协议', () => {
  test('型号的协议改变时复制对应型号并删除思考参数检测结论', () => {
    const next = refreshPulled(config(), 'relay', {
      source: 'models',
      models: [
        { id: 'claude-opus-5-custom', output: 'chat', kind: 'anthropic_messages', known: false },
        { id: 'pinned-model', output: 'chat', kind: 'openai_responses', known: false },
      ],
    } as never)!
    expect(next.catalog?.['claude-opus-5-custom|anthropic_messages']).toEqual({
      base: 'claude-opus-5',
    })
    expect(next.providers.relay?.models['claude-opus-5-custom']).toEqual({
      kind: 'anthropic_messages',
      transport: { toolCalls: { ok: true } as never },
    })
    expect(next.providers.relay?.models['pinned-model']?.transport).toEqual({ effort: false })
  })
})
