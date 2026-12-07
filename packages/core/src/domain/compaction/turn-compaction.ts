/**
 * 按执行轮数自动压缩的轮数：开启后，一条会话自上一次压缩以来完成的模型请求数达到该值、且上下文占用超过
 * 最低触发线（`COMPACT_TRIGGER_FLOOR`）时，在下一次请求发出之前压缩。开关是配置中的 `turnCompaction`，默认关闭。
 *
 * 一轮指模型完成一次请求；一条用户消息通常引发多轮。按比例的触发（`compact-percent.ts`）不受本项影响，
 * 两者先满足的一项触发。
 *
 * 设置页的滑块范围、配置校验与运行侧的解析都取自本文件。不要在别处另写范围：两处分别定义时，
 * 设置页可以保存一个运行侧拒绝的值。
 */

/**
 * 未配置轮数时的默认值。2026-12-07 一份本机账本中，顶层会话第 100 次请求时占用的中位数约为
 * 24.5 万 token，约为 1M 档默认触发线（40 万）的六成。
 */
export const TURN_COMPACTION_EVERY_DEFAULT = 100

/** 可选的最小轮数。 */
export const TURN_COMPACTION_EVERY_MIN = 20

/** 可选的最大轮数。 */
export const TURN_COMPACTION_EVERY_MAX = 500

/** 可选轮数的步长。 */
export const TURN_COMPACTION_EVERY_STEP = 10

/** 轮数是否可选：整数、步长的倍数、在范围内。 */
export function isTurnCompactionEvery(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value % TURN_COMPACTION_EVERY_STEP === 0 &&
    value >= TURN_COMPACTION_EVERY_MIN &&
    value <= TURN_COMPACTION_EVERY_MAX
  )
}

/** 配置值 `turnCompactionEvery` 的问题清单。空数组表示合法；缺省（undefined）合法。 */
export function turnCompactionEveryProblems(value: unknown): string[] {
  if (value === undefined) return []
  if (!isTurnCompactionEvery(value)) {
    return [
      `turnCompactionEvery 必须是 ${TURN_COMPACTION_EVERY_MIN} 至 ${TURN_COMPACTION_EVERY_MAX} 之间 ${TURN_COMPACTION_EVERY_STEP} 的倍数的整数，当前为 ${JSON.stringify(value)}`,
    ]
  }
  return []
}

/**
 * 解析后的轮数。不判定合法性：调用方先以 `turnCompactionEveryProblems` 校验，
 * 不合法时报错，不要改用缺省值。
 */
export function turnCompactionEveryOf(value: number | undefined): number {
  return value ?? TURN_COMPACTION_EVERY_DEFAULT
}
