import type { ProbeHistorySnapshot, ProbeSample } from "@/lib/devices"

/** 一天分成 48 格，每格半小时。 */
export const SLOT_COUNT = 48
export const SLOT_MS = 30 * 60_000

export interface LatencySlot {
  /** 这一格的起点（Unix 毫秒）。 */
  start: number
  /** `empty` 没有探测；`ok` 正常；`slow` 偏慢或偶尔丢包；`bad` 丢包严重。 */
  state: "empty" | "ok" | "slow" | "bad"
  /** 延迟中位数：偶尔一次的尖峰不影响；全丢为 null。 */
  rttMs: number | null
  lossPercent: number
}

/** 近 24 小时的探测记录按半小时归格，最后一格到 `endAt` 为止。 */
export function latencySlots(
  samples: readonly ProbeSample[],
  endAt: number
): LatencySlot[] {
  const startAt = endAt - SLOT_COUNT * SLOT_MS
  const buckets: ProbeSample[][] = Array.from({ length: SLOT_COUNT }, () => [])
  for (const sample of samples) {
    const index = Math.floor((sample.at - startAt) / SLOT_MS)
    // 右端点归最后一格
    buckets[sample.at === endAt ? SLOT_COUNT - 1 : index]?.push(sample)
  }
  return buckets.map((bucket, index) => {
    const values = bucket
      .flatMap((sample) => sample.rttMs ?? [])
      .sort((a, b) => a - b)
    const lossPercent =
      bucket.length > 0 ? (1 - values.length / bucket.length) * 100 : 0
    const rttMs = values[Math.floor(values.length / 2)] ?? null
    return {
      start: startAt + index * SLOT_MS,
      rttMs,
      lossPercent,
      state:
        bucket.length === 0
          ? "empty"
          : lossPercent >= 10
            ? "bad"
            : lossPercent > 0 || (rttMs ?? 0) >= 100
              ? "slow"
              : "ok",
    }
  })
}

/** 格式化时刻为 `HH:mm`。 */
export function formatHourMinute(atMs: number): string {
  const date = new Date(atMs)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const HOUR_MS = 3_600_000

/** 把只含最近几小时的记录 `next` 接到已有的 24 小时记录后面；目标以 `next` 为准，丢包率按整段重算。 */
export function mergeHistory(
  base: ProbeHistorySnapshot,
  next: ProbeHistorySnapshot
): ProbeHistorySnapshot {
  const from = next.at - 24 * HOUR_MS
  const until = next.at - next.hours * HOUR_MS
  return {
    ...next,
    hours: 24,
    monitors: next.monitors.map((monitor) => {
      const earlier =
        base.monitors.find((item) => item.id === monitor.id)?.samples ?? []
      const samples = [
        ...earlier.filter((item) => item.at >= from && item.at < until),
        ...monitor.samples,
      ]
      const lost = samples.filter((item) => item.rttMs == null).length
      return {
        ...monitor,
        samples,
        sampleCount: samples.length,
        lossPercent: samples.length > 0 ? (lost / samples.length) * 100 : 0,
      }
    }),
  }
}
