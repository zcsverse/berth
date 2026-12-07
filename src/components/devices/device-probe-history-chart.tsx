"use client"

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  buildProbeHistoryGeometry,
  findNearestHistoryPoint,
  formatHourMinute,
  type HistoryPointCoord,
} from "@/components/devices/probe-history-geometry"
import type { ProbeHistorySnapshot } from "@/lib/devices"
import { cn } from "@/lib/utils"

interface DeviceProbeHistoryChartProps {
  history?: ProbeHistorySnapshot | null
}

const VIEW_W = 640
const VIEW_H = 152
const PAD_LEFT = 38
const PAD_RIGHT = 12
const PAD_TOP = 12
const PAD_BOTTOM = 22

/** 详情区 24 小时网络延迟曲线卡片（按目标切换、统计摘要、丢包红点、悬停查看精确时刻与延迟）。 */
export function DeviceProbeHistoryChart({
  history,
}: DeviceProbeHistoryChartProps) {
  const t = useTranslations("Folder.devicesPanel")

  const monitors = useMemo(
    () => (history?.monitors ?? []).filter((m) => m.samples.length > 0),
    [history?.monitors]
  )

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [hovered, setHovered] = useState<HistoryPointCoord | null>(null)

  const activeMonitor = useMemo(() => {
    if (monitors.length === 0) return null
    return monitors.find((m) => m.id === selectedId) ?? monitors[0]
  }, [monitors, selectedId])

  const hours = history?.hours ?? 24

  const geometry = useMemo(() => {
    if (!activeMonitor) return null
    return buildProbeHistoryGeometry(activeMonitor.samples, {
      width: VIEW_W,
      height: VIEW_H,
      padLeft: PAD_LEFT,
      padRight: PAD_RIGHT,
      padTop: PAD_TOP,
      padBottom: PAD_BOTTOM,
      hours,
      nowMs: history?.at || undefined,
    })
  }, [activeMonitor, hours, history?.at])

  if (!activeMonitor || !geometry) return null

  const plotBottom = VIEW_H - PAD_BOTTOM
  const plotW = VIEW_W - PAD_LEFT - PAD_RIGHT
  const midY = PAD_TOP + (plotBottom - PAD_TOP) / 2

  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
    x: PAD_LEFT + ratio * plotW,
    label: formatHourMinute(
      geometry.startAt + ratio * (geometry.endAt - geometry.startAt)
    ),
  }))

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const svgX = ((e.clientX - rect.left) / rect.width) * VIEW_W
    setHovered(findNearestHistoryPoint(geometry.allPoints, svgX))
  }

  return (
    <div className="rounded border border-border/60 bg-card/40 p-2.5">
      {/* 顶部：标题 + 目标切换标签 | 24h 统计摘要 */}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-foreground">
            {t("probe.historyTitle", { hours })}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            {monitors.map((m) => {
              const active = m.id === activeMonitor.id
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(m.id)
                    setHovered(null)
                  }}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[11px] transition-colors",
                    active
                      ? "bg-primary/15 font-medium text-primary"
                      : "bg-muted/60 text-muted-foreground hover:bg-accent hover:text-foreground"
                  )}
                >
                  {m.name}
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-muted-foreground">
          {hovered ? (
            <span className="text-foreground">
              {formatHourMinute(hovered.sample.at)} ·{" "}
              {hovered.sample.rttMs != null ? (
                <span className="text-emerald-600 dark:text-emerald-400">
                  {hovered.sample.rttMs} ms
                </span>
              ) : (
                <span className="text-destructive">{t("probe.timeout")}</span>
              )}
            </span>
          ) : (
            <>
              <span>
                {t("probe.statAvg")}{" "}
                <span className="text-foreground">
                  {activeMonitor.avgRttMs != null
                    ? `${activeMonitor.avgRttMs.toFixed(1)}ms`
                    : "—"}
                </span>
              </span>
              <span>
                {t("probe.statMin")}{" "}
                <span className="text-foreground">
                  {activeMonitor.minRttMs != null
                    ? `${activeMonitor.minRttMs}ms`
                    : "—"}
                </span>
              </span>
              <span>
                {t("probe.statMax")}{" "}
                <span className="text-foreground">
                  {activeMonitor.maxRttMs != null
                    ? `${activeMonitor.maxRttMs}ms`
                    : "—"}
                </span>
              </span>
              <span>
                {t("probe.loss")}{" "}
                <span
                  className={cn(
                    activeMonitor.lossPercent > 0
                      ? activeMonitor.lossPercent >= 10
                        ? "text-destructive"
                        : "text-amber-600 dark:text-amber-400"
                      : "text-emerald-600 dark:text-emerald-400"
                  )}
                >
                  {activeMonitor.lossPercent.toFixed(1)}%
                </span>
              </span>
            </>
          )}
        </div>
      </div>

      {/* SVG 24h 时间轴延迟折线 + 丢包红点 */}
      <svg
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        className="h-36 w-full select-none"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHovered(null)}
      >
        {/* 横向参考网格线 */}
        {[PAD_TOP, midY, plotBottom].map((y, idx) => (
          <line
            key={idx}
            x1={PAD_LEFT}
            x2={VIEW_W - PAD_RIGHT}
            y1={y}
            y2={y}
            stroke="currentColor"
            strokeOpacity={idx === 2 ? 0.2 : 0.1}
            strokeDasharray={idx === 2 ? undefined : "2 3"}
          />
        ))}

        {/* Y 轴刻度 */}
        <text
          x={PAD_LEFT - 4}
          y={PAD_TOP + 3}
          textAnchor="end"
          className="fill-muted-foreground font-mono text-[9px]"
        >
          {geometry.yMax}
        </text>
        <text
          x={PAD_LEFT - 4}
          y={midY + 3}
          textAnchor="end"
          className="fill-muted-foreground font-mono text-[9px]"
        >
          {Math.round(geometry.yMax / 2)}
        </text>
        <text
          x={PAD_LEFT - 4}
          y={plotBottom + 3}
          textAnchor="end"
          className="fill-muted-foreground font-mono text-[9px]"
        >
          0
        </text>

        {/* X 轴时间刻度 */}
        {xTicks.map((tick, idx) => (
          <text
            key={idx}
            x={tick.x}
            y={VIEW_H - 5}
            textAnchor={
              idx === 0 ? "start" : idx === xTicks.length - 1 ? "end" : "middle"
            }
            className="fill-muted-foreground font-mono text-[9px]"
          >
            {tick.label}
          </text>
        ))}

        {/* 延迟折线分段（丢包/断档处自动断开） */}
        {geometry.segments.map((seg, idx) => {
          if (seg.length === 1) {
            return (
              <circle
                key={`dot-${idx}`}
                cx={seg[0].x}
                cy={seg[0].y}
                r="2"
                fill="#22c55e"
              />
            )
          }
          const d = seg
            .map(
              (p, i) =>
                `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`
            )
            .join(" ")
          return (
            <path
              key={`seg-${idx}`}
              d={d}
              fill="none"
              stroke="#22c55e"
              strokeWidth="1.5"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )
        })}

        {/* 丢包红点标记 */}
        {geometry.lossPoints.map((pt, idx) => (
          <circle
            key={`loss-${pt.sample.at}-${idx}`}
            cx={pt.x}
            cy={pt.y}
            r="2.4"
            className="fill-destructive"
          />
        ))}

        {/* 悬停指示线与高亮点 */}
        {hovered && (
          <>
            <line
              x1={hovered.x}
              x2={hovered.x}
              y1={PAD_TOP}
              y2={plotBottom}
              stroke="currentColor"
              strokeOpacity={0.35}
              strokeDasharray="2 2"
            />
            <circle
              cx={hovered.x}
              cy={hovered.y}
              r="3.2"
              className={
                hovered.sample.rttMs == null
                  ? "fill-destructive"
                  : "fill-emerald-500"
              }
            />
          </>
        )}
      </svg>
    </div>
  )
}
