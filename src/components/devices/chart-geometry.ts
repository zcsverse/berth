import {
  LEVEL_STROKE_COLORS,
  type MetricThresholds,
} from "@/components/devices/device-health"

/** 默认趋势图时间窗口：30 分钟。 */
export const CHART_WINDOW_MS = 30 * 60_000

/** 相邻采样点超过此间隔视为断档，折线断开留白。 */
export const CHART_GAP_MS = 35_000

export interface TimedValue {
  /** 采样时间戳（毫秒）。 */
  at: number
  /** 指标数值。 */
  value: number
}

export interface PlacedPoint {
  at: number
  value: number
  x: number
  y: number
}

export interface SeriesStats {
  count: number
  avg: number
  peak: number
  peakPoint: TimedValue | null
  latest: TimedValue | null
}

const fmt = (n: number) => (Math.round(n * 10) / 10).toString()

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/** 计算给定数值在绘图盒中的 y 坐标。 */
export function yForValue(
  value: number,
  max: number,
  height: number,
  pad: number
): number {
  const ceiling = Math.max(max, 1e-6)
  const ratio = clamp(value / ceiling, 0, 1)
  return pad + (height - pad * 2) * (1 - ratio)
}

/**
 * 将带时间戳的序列映射到 `width × height` 绘图区，并在断档处切分为多段 `runs`。
 * 窗口内有效样本少于 2 个时返回空数组，避免画单点噪点或贴底假线。
 */
export function placeSeries(
  points: readonly TimedValue[],
  options: {
    start: number
    end: number
    width: number
    height: number
    pad?: number
    max: number
    gapMs?: number
  }
): PlacedPoint[][] {
  const {
    start,
    end,
    width,
    height,
    pad = 4,
    max,
    gapMs = CHART_GAP_MS,
  } = options

  const span = Math.max(1, end - start)
  const valid = points.filter(
    (p) =>
      Number.isFinite(p.at) &&
      Number.isFinite(p.value) &&
      p.at >= start - gapMs &&
      p.at <= end + 1000
  )

  if (valid.length < 2) return []

  const runs: PlacedPoint[][] = []
  let current: PlacedPoint[] = []
  let prev: PlacedPoint | null = null

  for (const p of valid) {
    const x = clamp(((p.at - start) / span) * width, 0, width)
    const y = yForValue(p.value, max, height, pad)
    const placed: PlacedPoint = { at: p.at, value: p.value, x, y }

    if (prev && p.at - prev.at > gapMs) {
      if (current.length > 0) runs.push(current)
      current = [placed]
    } else if (prev && Math.abs(x - prev.x) < 0.05) {
      // 同一像素位置保留较新的读数，避免竖直毛刺
      current[current.length - 1] = placed
    } else {
      current.push(placed)
    }
    prev = placed
  }

  if (current.length > 0) runs.push(current)
  return runs.filter((run) => run.length > 0)
}

/**
 * Fritsch-Carlson 单调三次插值（与 d3.curveMonotoneX 等价）：
 * 曲线平滑且严格保持单调性，绝不会在极值处过冲出数据边界。
 */
export function monotonePath(points: readonly PlacedPoint[]): string {
  const n = points.length
  if (n === 0) return ""
  if (n === 1) {
    const p = points[0]
    return `M${fmt(p.x)} ${fmt(p.y)}L${fmt(p.x)} ${fmt(p.y)}`
  }
  if (n === 2) {
    return `M${fmt(points[0].x)} ${fmt(points[0].y)}L${fmt(points[1].x)} ${fmt(points[1].y)}`
  }

  const dx: number[] = new Array(n - 1)
  const dy: number[] = new Array(n - 1)
  const slope: number[] = new Array(n - 1)

  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = points[i + 1].x - points[i].x
    dy[i] = points[i + 1].y - points[i].y
    slope[i] = dx[i] > 0 ? dy[i] / dx[i] : 0
  }

  const tangent: number[] = new Array(n)
  tangent[0] = slope[0]
  tangent[n - 1] = slope[n - 2]

  for (let i = 1; i < n - 1; i += 1) {
    const s0 = slope[i - 1]
    const s1 = slope[i]
    if (s0 * s1 <= 0) {
      tangent[i] = 0
    } else {
      // 加权调和平均，确保切线斜率受邻段约束
      const w0 = dx[i - 1] + 2 * dx[i]
      const w1 = 2 * dx[i - 1] + dx[i]
      tangent[i] = (w0 + w1) / (w0 / s0 + w1 / s1)
    }
  }

  // 单调性限幅：每段端点切线不超过该段斜率的 3 倍
  for (let i = 0; i < n - 1; i += 1) {
    const s = slope[i]
    if (s === 0) {
      tangent[i] = 0
      tangent[i + 1] = 0
    } else {
      const a = tangent[i] / s
      const b = tangent[i + 1] / s
      const mag = a * a + b * b
      if (mag > 9) {
        const scale = 3 / Math.sqrt(mag)
        tangent[i] = scale * a * s
        tangent[i + 1] = scale * b * s
      }
    }
  }

  const cmds: string[] = [`M${fmt(points[0].x)} ${fmt(points[0].y)}`]
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i]
    const p1 = points[i + 1]
    const h = dx[i] / 3
    const minY = Math.min(p0.y, p1.y)
    const maxY = Math.max(p0.y, p1.y)
    const cp1x = p0.x + h
    const cp1y = clamp(p0.y + tangent[i] * h, minY, maxY)
    const cp2x = p1.x - h
    const cp2y = clamp(p1.y - tangent[i + 1] * h, minY, maxY)
    cmds.push(
      `C${fmt(cp1x)} ${fmt(cp1y)},${fmt(cp2x)} ${fmt(cp2y)},${fmt(p1.x)} ${fmt(p1.y)}`
    )
  }
  return cmds.join("")
}

/** 基于单调折线构造闭合面积路径（用于下方柔和渐变填充）。 */
export function areaPath(
  points: readonly PlacedPoint[],
  baseY: number
): string {
  if (points.length < 2) return ""
  const line = monotonePath(points)
  const first = points[0]
  const last = points[points.length - 1]
  return `${line}L${fmt(last.x)} ${fmt(baseY)}L${fmt(first.x)} ${fmt(baseY)}Z`
}

/** 计算窗口内均值、峰值点与最新点。 */
export function computeSeriesStats(
  points: readonly TimedValue[],
  start?: number
): SeriesStats {
  let sum = 0
  let count = 0
  let peak = -Infinity
  let peakPoint: TimedValue | null = null
  let latest: TimedValue | null = null

  for (const p of points) {
    if (!Number.isFinite(p.at) || !Number.isFinite(p.value)) continue
    if (start != null && p.at < start) continue
    sum += p.value
    count += 1
    if (p.value >= peak) {
      peak = p.value
      peakPoint = p
    }
    if (!latest || p.at >= latest.at) {
      latest = p
    }
  }

  return {
    count,
    avg: count > 0 ? sum / count : 0,
    peak: count > 0 ? peak : 0,
    peakPoint,
    latest,
  }
}

export interface GradientStop {
  /** 从底部（0%）到顶部（100%）的偏移百分比字符串。 */
  offset: string
  color: string
}

/**
 * 为垂直 SVG 线性渐变（y1="100%" y2="0%"）生成按健康阈值分段的硬切渐变 stop，
 * 使曲线在穿越 busy / strained / critical 阈值时自动切换对应颜色。
 */
export function thresholdGradientStops(
  thresholds: MetricThresholds,
  max = 100
): GradientStop[] {
  const pct = (v: number) => `${clamp((v / max) * 100, 0, 100).toFixed(1)}%`
  return [
    { offset: "0%", color: LEVEL_STROKE_COLORS.ok },
    { offset: pct(thresholds.busy), color: LEVEL_STROKE_COLORS.ok },
    { offset: pct(thresholds.busy), color: LEVEL_STROKE_COLORS.busy },
    { offset: pct(thresholds.strained), color: LEVEL_STROKE_COLORS.busy },
    { offset: pct(thresholds.strained), color: LEVEL_STROKE_COLORS.strained },
    { offset: pct(thresholds.critical), color: LEVEL_STROKE_COLORS.strained },
    { offset: pct(thresholds.critical), color: LEVEL_STROKE_COLORS.critical },
    { offset: "100%", color: LEVEL_STROKE_COLORS.critical },
  ]
}
