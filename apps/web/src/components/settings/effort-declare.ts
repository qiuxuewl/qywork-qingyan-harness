/**
 * 在设置页声明型号的思考档位。
 *
 * 检测只在接口拒绝非法档位时写入档位结论（`toTransportCapabilities`）。接口对任何取值都不报错时，检测得到的是
 * 被接受的候选档位，结论为未确认，未收录的型号因此没有可选的推理等级。用户确认后，候选档位与参数格式写入模型库覆盖
 * （`catalog` 的 `thinking` 与 `effortLevels`），与手工修改 `config.json` 的同两项等价。
 * 不要写入 `transport`：它只保存检测确认的结论，下一次检测会覆盖。
 */

import type { EffortLevel, ThinkingMode } from '@qywork/core'
import type { ProbeResult, RedactedConfig } from '../../lib/store/index.ts'

export interface EffortDeclaration {
  thinking: ThinkingMode
  effortLevels: EffortLevel[]
}

/** 模型库覆盖的键：型号 × 实际使用的协议。 */
export function overrideKey(id: string, kind: string): string {
  return `${id}|${kind}`
}

/** 检测中被接口接受、但结论为未确认的候选档位。检测已确认、未检测档位或没有候选时为 null。 */
export function effortCandidate(outcome: ProbeResult['outcome']): EffortDeclaration | null {
  if (!outcome.reachable || !outcome.inconclusive.includes('effort')) return null
  if (!outcome.thinking || outcome.effortLevels.length === 0) return null
  return { thinking: outcome.thinking, effortLevels: [...outcome.effortLevels] }
}

/** 覆盖中是否声明了档位。 */
export function declaresEffort(cfg: RedactedConfig, key: string): boolean {
  return cfg.catalog?.[key]?.effortLevels !== undefined
}

export function withDeclaredEffort(
  cur: RedactedConfig,
  key: string,
  declared: EffortDeclaration,
): RedactedConfig {
  return {
    ...cur,
    catalog: { ...cur.catalog, [key]: { ...cur.catalog?.[key], ...declared } },
  }
}

/** 删除覆盖中的档位与参数格式；条目不再含其他字段时删除条目，没有条目时省略 `catalog`。 */
export function withoutDeclaredEffort(cur: RedactedConfig, key: string): RedactedConfig {
  const entry = cur.catalog?.[key]
  if (!entry) return cur
  const { thinking: _thinking, effortLevels: _levels, ...kept } = entry
  const { [key]: _entry, ...others } = cur.catalog ?? {}
  const catalog = Object.keys(kept).length ? { ...others, [key]: kept } : others
  const { catalog: _catalog, ...rest } = cur
  return Object.keys(catalog).length ? { ...rest, catalog } : rest
}
