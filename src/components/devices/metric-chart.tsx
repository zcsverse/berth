"use client"

import {
  Fragment,
  useId,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react"
import { useTranslations } from "next-intl"
import {
  areaPath,
  CHART_WINDOW_MS,
  monotonePath,
  niceBytesCeiling,
  placeSeries,
  smoothSeries,
  type TimedValue,
} from "@/components/devices/chart-geometry"
import { formatHourMinute } from "@/components/devices/latency-slots"

const WIDTH = 300
const HEIGHT = 96

interface MetricChartProps {
  title: string
  /** 标题右侧的说明；指着曲线时换成那一刻的时间与读数。 */
  detail?: ReactNode
  /** 标题下的主读数。 */
  children: ReactNode
  series: ReadonlyArray<{
    color: string
    /** 多条线时读数前的标记（`↓`）。 */
    mark?: string
    points: readonly TimedValue[]
  }>
  /** 最近一次采样的时刻，曲线右端。 */
  now: number
  /** 纵轴上限；不给就按字节数自适应。 */
  max?: number
  format: (value: number) => string
}

/** 近 30 分钟的曲线：左侧是刻度，下面是时刻；断档留白。指针或左右方向键逐点看读数。 */
export function MetricChart({
  title,
  detail,
  children,
  series,
  now,
  max,
  format,
}: MetricChartProps) {
  const t = useTranslations("Folder.devicesPanel")
  const gradient = useId().replace(/:/g, "")
  const start = now - CHART_WINDOW_MS
  const smooth = useMemo(
    () => series.map((line) => smoothSeries(line.points, start)),
    [series, start]
  )
  const top =
    max ??
    niceBytesCeiling(
      smooth.flat().reduce((peak, point) => Math.max(peak, point.value), 0)
    )
  const lines = useMemo(
    () =>
      smooth.map((points) =>
        placeSeries(points, {
          start,
          end: now,
          width: WIDTH,
          height: HEIGHT,
          pad: 2,
          max: top,
        })
      ),
    [smooth, start, now, top]
  )
  const placed = lines.map((runs) => runs.flat())
  const count = placed[0]?.length ?? 0
  const [index, setIndex] = useState<number | null>(null)
  const at = index == null ? undefined : placed[0]?.[index]

  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key]
    if (event.key === "Escape") setIndex(null)
    if (!step || count === 0) return
    event.preventDefault()
    setIndex((current) =>
      Math.min(count - 1, Math.max(0, (current ?? count) + step))
    )
  }

  return (
    <section className="flex min-w-0 flex-col rounded-xl bg-card px-4 py-3.5 ring-1 ring-border">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="shrink-0 font-semibold">{title}</h3>
        <span className="truncate text-xs text-muted-foreground tabular-nums">
          {at ? (
            <span className="text-foreground">
              {formatHourMinute(at.at)}
              {series.map((line, i) => {
                const point = placed[i][index!]
                return point ? (
                  <Fragment key={i}>
                    {" · "}
                    {line.mark} {format(point.value)}
                  </Fragment>
                ) : null
              })}
            </span>
          ) : (
            detail
          )}
        </span>
      </div>
      <div className="mt-2 mb-3 flex h-12 items-center">{children}</div>
      <div
        role="img"
        aria-label={title}
        tabIndex={count > 0 ? 0 : -1}
        className="relative mt-auto h-24 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onKeyDown={onKeyDown}
        onBlur={() => setIndex(null)}
        onMouseLeave={() => setIndex(null)}
        onMouseMove={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          if (rect.width <= 0 || count === 0) return
          const x = ((event.clientX - rect.left) / rect.width) * WIDTH
          let nearest = 0
          placed[0].forEach((point, i) => {
            if (Math.abs(point.x - x) < Math.abs(placed[0][nearest].x - x))
              nearest = i
          })
          setIndex(nearest)
        }}
      >
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="none"
          aria-hidden
          className="absolute inset-0 size-full"
          fill="none"
        >
          <defs>
            {series.map((line, i) => (
              <linearGradient
                key={i}
                id={`${gradient}-${i}`}
                x1="0"
                y1="0"
                x2="0"
                y2={HEIGHT}
                gradientUnits="userSpaceOnUse"
              >
                <stop stopColor={line.color} stopOpacity="0.28" />
                <stop offset="1" stopColor={line.color} stopOpacity="0" />
              </linearGradient>
            ))}
          </defs>
          <path
            d={`M0 0.5H${WIDTH}M0 ${HEIGHT / 2}H${WIDTH}M0 ${HEIGHT - 0.5}H${WIDTH}`}
            className="stroke-border"
            strokeDasharray="3 4"
            vectorEffect="non-scaling-stroke"
          />
          {lines.map((runs, i) =>
            runs.map((run, j) => (
              <Fragment key={`${i}-${j}`}>
                <path
                  d={areaPath(run, HEIGHT)}
                  fill={`url(#${gradient}-${i})`}
                />
                <path
                  d={monotonePath(run)}
                  stroke={series[i].color}
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              </Fragment>
            ))
          )}
          {at ? (
            <path
              d={`M${at.x} 0V${HEIGHT}`}
              className="stroke-foreground/40"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
        {[top, top / 2].map((value, i) => (
          <span
            key={i}
            className="pointer-events-none absolute left-0 rounded-sm bg-card/80 pr-1 text-[10px] leading-3.5 text-muted-foreground tabular-nums"
            style={{ top: `calc(${i * 50}% + 1px)` }}
          >
            {format(value)}
          </span>
        ))}
      </div>
      <div className="mt-1.5 flex justify-between text-[11px] text-muted-foreground tabular-nums">
        <span>{formatHourMinute(start)}</span>
        <span>{formatHourMinute(now - CHART_WINDOW_MS / 2)}</span>
        <span>{t("now")}</span>
      </div>
    </section>
  )
}
