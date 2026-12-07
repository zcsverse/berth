import type { ProbeSample } from "@/lib/devices"

export interface HistoryPointCoord {
  x: number
  y: number
  sample: ProbeSample
}

export interface HistoryChartGeometry {
  /** 连续成功采样点的折线分段（遇到丢包或大间隙自动断开）。 */
  segments: HistoryPointCoord[][]
  /** 丢包点坐标（固定显示在图表底部红点）。 */
  lossPoints: HistoryPointCoord[]
  /** 全部样本点（按时间升序，用于悬停吸附）。 */
  allPoints: HistoryPointCoord[]
  /** Y 轴上限（毫秒，向上取整为易读刻度）。 */
  yMax: number
  /** 窗口起点（Unix 毫秒）。 */
  startAt: number
  /** 窗口终点（Unix 毫秒）。 */
  endAt: number
}

/** 计算易读的延迟 Y 轴上限（毫秒）。 */
export function niceLatencyCeiling(maxRtt: number): number {
  if (!Number.isFinite(maxRtt) || maxRtt <= 0) return 100
  const padded = maxRtt * 1.15
  if (padded <= 20) return 20
  if (padded <= 50) return 50
  if (padded <= 100) return 100
  if (padded <= 200) return 200
  if (padded <= 500) return Math.ceil(padded / 50) * 50
  return Math.ceil(padded / 100) * 100
}

/** 将 24h 延迟样本映射为 SVG 坐标、折线分段（丢包自然断口）与丢包红点。 */
export function buildProbeHistoryGeometry(
  samples: ProbeSample[],
  options: {
    width: number
    height: number
    padLeft?: number
    padRight?: number
    padTop?: number
    padBottom?: number
    hours?: number
    nowMs?: number
  }
): HistoryChartGeometry {
  const padLeft = options.padLeft ?? 36
  const padRight = options.padRight ?? 10
  const padTop = options.padTop ?? 10
  const padBottom = options.padBottom ?? 20
  const hours = Math.max(1, Math.min(24, options.hours ?? 24))
  const windowMs = hours * 3_600 * 1_000
  const latestSampleAt =
    samples.length > 0 ? samples[samples.length - 1].at : Date.now()
  const endAt = Math.max(options.nowMs ?? Date.now(), latestSampleAt)
  const startAt = endAt - windowMs

  const plotW = Math.max(1, options.width - padLeft - padRight)
  const plotH = Math.max(1, options.height - padTop - padBottom)

  let maxRtt = 0
  for (const s of samples) {
    if (s.rttMs != null && s.rttMs > maxRtt) {
      maxRtt = s.rttMs
    }
  }
  const yMax = niceLatencyCeiling(maxRtt)

  const xOf = (at: number) => {
    const ratio = Math.min(1, Math.max(0, (at - startAt) / windowMs))
    return padLeft + ratio * plotW
  }
  const yOf = (rttMs: number) => {
    const ratio = Math.min(1, Math.max(0, rttMs / yMax))
    return padTop + (1 - ratio) * plotH
  }
  const lossY = padTop + plotH - 2

  const segments: HistoryPointCoord[][] = []
  const lossPoints: HistoryPointCoord[] = []
  const allPoints: HistoryPointCoord[] = []
  let current: HistoryPointCoord[] = []

  // 相邻样本时间间隔超过 15 分钟视作采集断档，折线断开不硬连
  const GAP_BREAK_MS = 15 * 60 * 1_000
  let prevAt: number | null = null

  for (const sample of samples) {
    if (sample.at < startAt || sample.at > endAt) continue
    const x = xOf(sample.at)
    if (sample.rttMs == null) {
      if (current.length > 0) {
        segments.push(current)
        current = []
      }
      const pt: HistoryPointCoord = { x, y: lossY, sample }
      lossPoints.push(pt)
      allPoints.push(pt)
    } else {
      if (
        prevAt != null &&
        sample.at - prevAt > GAP_BREAK_MS &&
        current.length > 0
      ) {
        segments.push(current)
        current = []
      }
      const pt: HistoryPointCoord = { x, y: yOf(sample.rttMs), sample }
      current.push(pt)
      allPoints.push(pt)
    }
    prevAt = sample.at
  }
  if (current.length > 0) {
    segments.push(current)
  }

  return {
    segments,
    lossPoints,
    allPoints,
    yMax,
    startAt,
    endAt,
  }
}

/** 按鼠标 SVG X 坐标查找最近的样本点（超出最大吸附半径返回 null）。 */
export function findNearestHistoryPoint(
  points: HistoryPointCoord[],
  targetX: number,
  maxDistancePx = 28
): HistoryPointCoord | null {
  if (points.length === 0) return null
  let best: HistoryPointCoord | null = null
  let bestDist = Infinity
  for (const pt of points) {
    const dist = Math.abs(pt.x - targetX)
    if (dist < bestDist) {
      bestDist = dist
      best = pt
    }
  }
  return bestDist <= maxDistancePx ? best : null
}

/** 格式化时刻为 `HH:mm`。 */
export function formatHourMinute(atMs: number): string {
  const d = new Date(atMs)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
