"use client"

import {
  useId,
  useMemo,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react"
import {
  areaPath,
  CHART_WINDOW_MS,
  computeSeriesStats,
  monotonePath,
  placeSeries,
  thresholdGradientStops,
  yForValue,
  type PlacedPoint,
  type TimedValue,
} from "@/components/devices/chart-geometry"
import {
  LEVEL_STROKE_COLORS,
  metricValueToneClass,
  type HealthLevel,
  type MetricThresholds,
} from "@/components/devices/device-health"
import { cn } from "@/lib/utils"

const SVG_WIDTH = 280
const SVG_HEIGHT = 76
const SVG_PAD = 6

export interface MetricChartLabels {
  avg: string
  peak: string
  now: string
  agoMin: (mins: number) => string
  agoSec: (secs: number) => string
}

interface MetricChartProps {
  title: string
  subtitle?: string
  /** 当前展示的大号主数值（例如 `86%` 或 `4.2 MB/s`）。 */
  currentDisplay: string
  /** 仅用于百分比类图表的健康染色；OK 保持正文色。 */
  level?: HealthLevel
  /** 30 分钟内的带时间戳采样序列。 */
  points: readonly TimedValue[]
  /** 窗口右边界时间戳（毫秒）。 */
  now: number
  /** 若提供阈值，则按 0..100 百分比模式绘制阈值参考带与分段色渐变。 */
  thresholds?: MetricThresholds
  /** 自适应模式下的主色（用于网速等无健康阈值的曲线）。 */
  accentColor?: string
  /** 格式化单个数值（用于 avg / peak / hover 读数）。 */
  formatValue: (value: number) => string
  /** 底部附加信息区（如 Swap 明细或收发速率拆解）。 */
  footer?: React.ReactNode
  labels: MetricChartLabels
}

function formatPointAge(
  now: number,
  at: number,
  labels: MetricChartLabels
): string {
  const diffSec = Math.max(0, Math.round((now - at) / 1000))
  if (diffSec < 5) return labels.now
  if (diffSec < 60) return labels.agoSec(diffSec)
  return labels.agoMin(Math.round(diffSec / 60))
}

/**
 * 原生 SVG 30 分钟趋势图：
 * - 单调三次插值（无过冲）
 * - 断档自动留白，少于 2 个点不画假线
 * - 阈值参考带 + 垂直渐变分段着色 + 峰值标注
 * - 鼠标 hover 与键盘左右方向键逐点读数
 */
export function MetricChart({
  title,
  subtitle,
  currentDisplay,
  level = "ok",
  points,
  now,
  thresholds,
  accentColor = "#38bdf8",
  formatValue,
  footer,
  labels,
}: MetricChartProps) {
  const gradBaseId = useId().replace(/:/g, "")
  const strokeGradId = `fm-stroke-${gradBaseId}`
  const fillGradId = `fm-fill-${gradBaseId}`

  const start = now - CHART_WINDOW_MS

  const stats = useMemo(
    () => computeSeriesStats(points, start),
    [points, start]
  )

  const maxVal = useMemo(() => {
    if (thresholds) return 100
    return Math.max(1024, stats.peak * 1.15)
  }, [thresholds, stats.peak])

  const runs = useMemo(
    () =>
      placeSeries(points, {
        start,
        end: now,
        width: SVG_WIDTH,
        height: SVG_HEIGHT,
        pad: SVG_PAD,
        max: maxVal,
      }),
    [points, start, now, maxVal]
  )

  const flatPlaced = useMemo<PlacedPoint[]>(() => runs.flat(), [runs])

  const [inspectIdx, setInspectIdx] = useState<number | null>(null)
  const inspected =
    inspectIdx != null && inspectIdx >= 0 && inspectIdx < flatPlaced.length
      ? flatPlaced[inspectIdx]
      : null

  const peakPlaced = useMemo(() => {
    if (!stats.peakPoint || flatPlaced.length < 2) return null
    let best: PlacedPoint | null = null
    for (const p of flatPlaced) {
      if (!best || p.value >= best.value) best = p
    }
    return best
  }, [flatPlaced, stats.peakPoint])

  const latestPlaced =
    flatPlaced.length > 0 ? flatPlaced[flatPlaced.length - 1] : null

  const gradientStops = useMemo(
    () => (thresholds ? thresholdGradientStops(thresholds, 100) : null),
    [thresholds]
  )

  const handleMouseMove = (e: MouseEvent<SVGSVGElement>) => {
    if (flatPlaced.length === 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const svgX = ((e.clientX - rect.left) / rect.width) * SVG_WIDTH
    let nearestIdx = 0
    let nearestDist = Infinity
    for (let i = 0; i < flatPlaced.length; i += 1) {
      const dist = Math.abs(flatPlaced[i].x - svgX)
      if (dist < nearestDist) {
        nearestDist = dist
        nearestIdx = i
      }
    }
    setInspectIdx(nearestIdx)
  }

  const handleKeyDown = (e: KeyboardEvent<SVGSVGElement>) => {
    if (flatPlaced.length === 0) return
    if (e.key === "ArrowLeft") {
      e.preventDefault()
      setInspectIdx((curr) =>
        curr == null ? flatPlaced.length - 1 : Math.max(0, curr - 1)
      )
    } else if (e.key === "ArrowRight") {
      e.preventDefault()
      setInspectIdx((curr) =>
        curr == null
          ? flatPlaced.length - 1
          : Math.min(flatPlaced.length - 1, curr + 1)
      )
    } else if (e.key === "Escape") {
      setInspectIdx(null)
    }
  }

  const strokeRef = gradientStops ? `url(#${strokeGradId})` : accentColor
  const baseY = SVG_HEIGHT - SVG_PAD
  const latestDotColor = thresholds
    ? LEVEL_STROKE_COLORS[level === "offline" ? "ok" : level]
    : accentColor

  return (
    <div className="flex flex-col rounded border border-border/60 bg-card/40 p-2.5">
      {/* 标题与副信息 */}
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="font-medium text-foreground">{title}</span>
        {subtitle && (
          <span className="truncate font-mono text-[11px]">{subtitle}</span>
        )}
      </div>

      {/* 主数字 + 均值/峰值（或当前巡检点位读数） */}
      <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <span
          className={cn(
            "font-mono text-lg font-semibold leading-none tabular-nums",
            inspected ? "text-foreground" : metricValueToneClass(level)
          )}
        >
          {inspected ? formatValue(inspected.value) : currentDisplay}
        </span>

        <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
          {inspected ? (
            <span className="text-foreground">
              {formatPointAge(now, inspected.at, labels)}
            </span>
          ) : stats.count >= 2 ? (
            <>
              {labels.avg} {formatValue(stats.avg)} · {labels.peak}{" "}
              {formatValue(stats.peak)}
            </>
          ) : null}
        </span>
      </div>

      {/* SVG 趋势图 */}
      <div className="mt-2">
        <svg
          viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
          className="h-[76px] w-full select-none overflow-visible rounded-sm focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          role="img"
          tabIndex={flatPlaced.length > 0 ? 0 : -1}
          aria-label={`${title} ${currentDisplay}`}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setInspectIdx(null)}
          onBlur={() => setInspectIdx(null)}
          onKeyDown={handleKeyDown}
        >
          <defs>
            {gradientStops && (
              <linearGradient
                id={strokeGradId}
                x1="0"
                y1={baseY}
                x2="0"
                y2={SVG_PAD}
                gradientUnits="userSpaceOnUse"
              >
                {gradientStops.map((stop, idx) => (
                  <stop
                    key={`${stop.offset}-${idx}`}
                    offset={stop.offset}
                    stopColor={stop.color}
                  />
                ))}
              </linearGradient>
            )}
            <linearGradient id={fillGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={latestDotColor} stopOpacity="0.20" />
              <stop
                offset="100%"
                stopColor={latestDotColor}
                stopOpacity="0.01"
              />
            </linearGradient>
          </defs>

          {/* 基准底线与 50% 辅助线 */}
          <line
            x1={0}
            y1={baseY}
            x2={SVG_WIDTH}
            y2={baseY}
            className="stroke-border/60"
            strokeWidth="1"
          />
          {thresholds && (
            <>
              <line
                x1={0}
                y1={yForValue(50, 100, SVG_HEIGHT, SVG_PAD)}
                x2={SVG_WIDTH}
                y2={yForValue(50, 100, SVG_HEIGHT, SVG_PAD)}
                className="stroke-border/40"
                strokeWidth="0.75"
                strokeDasharray="2 3"
              />
              {/* 阈值色带与参考线 */}
              <rect
                x={0}
                y={yForValue(thresholds.strained, 100, SVG_HEIGHT, SVG_PAD)}
                width={SVG_WIDTH}
                height={
                  yForValue(thresholds.busy, 100, SVG_HEIGHT, SVG_PAD) -
                  yForValue(thresholds.strained, 100, SVG_HEIGHT, SVG_PAD)
                }
                fill={LEVEL_STROKE_COLORS.busy}
                fillOpacity="0.06"
              />
              <rect
                x={0}
                y={yForValue(thresholds.critical, 100, SVG_HEIGHT, SVG_PAD)}
                width={SVG_WIDTH}
                height={
                  yForValue(thresholds.strained, 100, SVG_HEIGHT, SVG_PAD) -
                  yForValue(thresholds.critical, 100, SVG_HEIGHT, SVG_PAD)
                }
                fill={LEVEL_STROKE_COLORS.strained}
                fillOpacity="0.08"
              />
              <rect
                x={0}
                y={SVG_PAD}
                width={SVG_WIDTH}
                height={
                  yForValue(thresholds.critical, 100, SVG_HEIGHT, SVG_PAD) -
                  SVG_PAD
                }
                fill={LEVEL_STROKE_COLORS.critical}
                fillOpacity="0.10"
              />
              <line
                x1={0}
                y1={yForValue(thresholds.busy, 100, SVG_HEIGHT, SVG_PAD)}
                x2={SVG_WIDTH}
                y2={yForValue(thresholds.busy, 100, SVG_HEIGHT, SVG_PAD)}
                stroke={LEVEL_STROKE_COLORS.busy}
                strokeOpacity="0.35"
                strokeWidth="0.75"
              />
              <line
                x1={0}
                y1={yForValue(thresholds.strained, 100, SVG_HEIGHT, SVG_PAD)}
                x2={SVG_WIDTH}
                y2={yForValue(thresholds.strained, 100, SVG_HEIGHT, SVG_PAD)}
                stroke={LEVEL_STROKE_COLORS.strained}
                strokeOpacity="0.4"
                strokeWidth="0.75"
              />
              <line
                x1={0}
                y1={yForValue(thresholds.critical, 100, SVG_HEIGHT, SVG_PAD)}
                x2={SVG_WIDTH}
                y2={yForValue(thresholds.critical, 100, SVG_HEIGHT, SVG_PAD)}
                stroke={LEVEL_STROKE_COLORS.critical}
                strokeOpacity="0.45"
                strokeWidth="0.75"
              />
            </>
          )}

          {/* 分段单调曲线与柔和渐变填充 */}
          {runs.map((run, idx) => (
            <g key={idx}>
              {run.length >= 2 && (
                <path d={areaPath(run, baseY)} fill={`url(#${fillGradId})`} />
              )}
              <path
                d={monotonePath(run)}
                fill="none"
                stroke={strokeRef}
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          ))}

          {/* 峰值空心标记点 */}
          {peakPlaced && peakPlaced !== latestPlaced && !inspected && (
            <circle
              cx={peakPlaced.x}
              cy={peakPlaced.y}
              r={2.5}
              className="fill-background"
              stroke={strokeRef}
              strokeWidth="1.5"
            />
          )}

          {/* 最新读数实心点 */}
          {latestPlaced && !inspected && (
            <circle
              cx={latestPlaced.x}
              cy={latestPlaced.y}
              r={2.75}
              fill={latestDotColor}
            />
          )}

          {/* 鼠标 / 键盘巡检准星 */}
          {inspected && (
            <g>
              <line
                x1={inspected.x}
                y1={SVG_PAD}
                x2={inspected.x}
                y2={baseY}
                className="stroke-foreground/40"
                strokeWidth="1"
                strokeDasharray="2 2"
              />
              <circle
                cx={inspected.x}
                cy={inspected.y}
                r={3.25}
                className="fill-background stroke-foreground"
                strokeWidth="1.75"
              />
            </g>
          )}
        </svg>

        {/* 时间轴刻度 */}
        <div className="mt-1 flex justify-between font-mono text-[10px] text-muted-foreground/80">
          <span>-30m</span>
          <span>-15m</span>
          <span>{labels.now}</span>
        </div>
      </div>

      {footer && (
        <div className="mt-2 border-t border-border/40 pt-1.5">{footer}</div>
      )}
    </div>
  )
}
