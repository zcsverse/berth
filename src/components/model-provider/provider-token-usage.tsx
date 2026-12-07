"use client"

import { useEffect, useMemo, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import {
  readProviderTokenUsage,
  type ProviderTokenUsageReport,
} from "@/lib/transport/usage"
import { cn } from "@/lib/utils"

const RANGES = [1, 7, 30] as const
type RangeDays = (typeof RANGES)[number]
type DetailTab = "models" | "tools" | "recent"

const CHART_W = 520
const CHART_H = 110
const CHART_X0 = 36

/**
 * 单个模型服务商 / 订阅的 Token 用量与工具调用详情面板（数据来自标准 OTLP 遥测）。
 * 对标 Magpie / cc-switch：汇总 + 每日趋势 + 模型分项 + 工具调用 + 最近请求记录；无数据时不渲染。
 */
export function ProviderTokenUsage({ providerKey }: { providerKey: string }) {
  const t = useTranslations("ModelProviderSettings.tokenUsage")
  const format = useFormatter()
  const [days, setDays] = useState<RangeDays>(7)
  const [activeTab, setActiveTab] = useState<DetailTab>("models")
  const [report, setReport] = useState<ProviderTokenUsageReport | null>(null)
  const [hasAnyHistory, setHasAnyHistory] = useState(false)

  useEffect(() => {
    if (!providerKey || typeof readProviderTokenUsage !== "function") return
    let cancelled = false
    void readProviderTokenUsage(providerKey, days)
      .then((next) => {
        if (cancelled) return
        setReport(next)
        if (
          next.summary.totalTokens > 0 ||
          next.summary.requests > 0 ||
          (next.byTool?.length ?? 0) > 0
        ) {
          setHasAnyHistory(true)
        }
      })
      .catch(() => {
        if (!cancelled) setReport(null)
      })
    return () => {
      cancelled = true
    }
  }, [providerKey, days])

  const chart = useMemo(() => {
    if (!report || days <= 1) return null
    const byDay = new Map(report.daily.map((row) => [row.day, row.totalTokens]))
    const today = new Date()
    const bars = Array.from({ length: days }, (_, index) => {
      const date = new Date(today)
      date.setDate(today.getDate() - (days - 1 - index))
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
      return {
        label: `${date.getMonth() + 1}-${date.getDate()}`,
        total: byDay.get(key) ?? 0,
      }
    })
    const max = Math.max(1, ...bars.map((item) => item.total))
    return { bars, max }
  }, [report, days])

  // 无数据时直接不显示（也不占位）。
  if (
    !report ||
    (!hasAnyHistory &&
      report.summary.totalTokens === 0 &&
      report.summary.requests === 0 &&
      (report.byTool?.length ?? 0) === 0)
  ) {
    return null
  }

  const compact = (value: number) =>
    format.number(value, { notation: "compact", maximumFractionDigits: 1 })

  const formatDuration = (ms: number) => {
    if (ms <= 0) return "—"
    if (ms < 1000) return `${ms}ms`
    return `${(ms / 1000).toFixed(1)}s`
  }

  const formatTime = (ms: number) => {
    if (!ms) return ""
    const d = new Date(ms)
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`
  }

  const { summary } = report
  const contextTokens =
    summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens
  const cacheHit =
    contextTokens > 0 ? summary.cacheReadTokens / contextTokens : null

  const stats = [
    { label: t("tokens"), value: compact(summary.totalTokens) },
    { label: t("requests"), value: format.number(summary.requests) },
    {
      label: t("cacheHit"),
      value:
        cacheHit == null ? "—" : format.number(cacheHit, { style: "percent" }),
    },
    summary.avgTtftMs > 0
      ? { label: t("avgTtft"), value: formatDuration(summary.avgTtftMs) }
      : { label: t("output"), value: compact(summary.outputTokens) },
  ]

  const barGap = days >= 30 ? 2 : 4
  const barWidth = Math.max(
    4,
    (CHART_W - CHART_X0) / Math.max(1, days) - barGap
  )
  const tickStep = days >= 30 ? 6 : 1

  const byTool = report.byTool ?? []
  const recent = report.recent ?? []
  const tabs: Array<{ id: DetailTab; label: string; count: number }> = [
    { id: "models", label: t("modelsTitle"), count: report.byModel.length },
    ...(byTool.length > 0
      ? [{ id: "tools" as const, label: t("toolsTitle"), count: byTool.length }]
      : []),
    ...(recent.length > 0
      ? [
          {
            id: "recent" as const,
            label: t("recentTitle"),
            count: recent.length,
          },
        ]
      : []),
  ]
  const resolvedTab: DetailTab = tabs.some((item) => item.id === activeTab)
    ? activeTab
    : "models"

  return (
    <section className="space-y-2.5 rounded-lg border bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {t("title")}
        </span>
        <div className="inline-flex items-center rounded-md border bg-background p-0.5 text-[11px]">
          {RANGES.map((range) => (
            <button
              key={range}
              type="button"
              onClick={() => setDays(range)}
              className={cn(
                "rounded px-2 py-0.5 transition-colors",
                days === range
                  ? "bg-muted font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {t(`range${range}d`)}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-4 gap-1.5">
        {stats.map((stat) => (
          <div key={stat.label} className="rounded-md bg-muted px-2 py-1.5">
            <div className="text-[10px] text-muted-foreground">
              {stat.label}
            </div>
            <div className="text-sm font-semibold tabular-nums">
              {stat.value}
            </div>
          </div>
        ))}
      </div>

      {chart && summary.totalTokens > 0 ? (
        <svg
          viewBox={`0 0 ${CHART_W} ${CHART_H}`}
          className="w-full"
          role="img"
          aria-label={t("title")}
        >
          {[0.5, 1].map((fraction) => {
            const lineY = CHART_H - 16 - (CHART_H - 22) * fraction
            return (
              <g key={fraction}>
                <line
                  x1={CHART_X0}
                  x2={CHART_W}
                  y1={lineY}
                  y2={lineY}
                  stroke="var(--border)"
                  strokeDasharray="2 3"
                />
                <text
                  x={0}
                  y={lineY + 3}
                  className="fill-muted-foreground text-[10px]"
                >
                  {compact(chart.max * fraction)}
                </text>
              </g>
            )
          })}
          {chart.bars.map((bar, index) => {
            const x = CHART_X0 + index * (barWidth + barGap)
            const h = (bar.total / chart.max) * (CHART_H - 22)
            return (
              <g key={bar.label}>
                {bar.total > 0 ? (
                  <rect
                    x={x}
                    y={CHART_H - 16 - h}
                    width={barWidth}
                    height={Math.max(h, 1.5)}
                    rx={2}
                    fill="var(--chart-1)"
                  >
                    <title>{`${bar.label} · ${compact(bar.total)}`}</title>
                  </rect>
                ) : null}
                {index % tickStep === 0 ? (
                  <text
                    x={x}
                    y={CHART_H - 2}
                    className="fill-muted-foreground text-[10px]"
                  >
                    {bar.label}
                  </text>
                ) : null}
              </g>
            )
          })}
        </svg>
      ) : null}

      {tabs.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1 border-b border-border/60 pb-1">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "rounded px-2 py-0.5 text-[11px] transition-colors",
                  resolvedTab === tab.id
                    ? "bg-muted font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {tab.label}
                <span className="ml-1 text-[10px] text-muted-foreground">
                  {tab.count}
                </span>
              </button>
            ))}
          </div>

          {resolvedTab === "models" && report.byModel.length > 0 ? (
            <div className="divide-y divide-border/60 rounded-md border bg-background/50">
              {report.byModel.map((row) => {
                const share =
                  summary.totalTokens > 0
                    ? Math.round((row.totalTokens / summary.totalTokens) * 100)
                    : 0
                const rowContext =
                  row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens
                const rowCacheHit =
                  rowContext > 0
                    ? Math.round((row.cacheReadTokens / rowContext) * 100)
                    : null
                return (
                  <div
                    key={`${row.model}:${row.agent}`}
                    className="space-y-1 px-2.5 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] font-medium text-foreground">
                        {row.model}
                      </span>
                      <span className="h-[5px] w-12 shrink-0 overflow-hidden rounded-full bg-muted">
                        <span
                          className="block h-full rounded-full bg-[var(--chart-1)]"
                          style={{ width: `${Math.max(share, 2)}%` }}
                        />
                      </span>
                      <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                        {t("modelRequests", { count: row.requests })}
                      </span>
                      <span className="w-14 shrink-0 text-right tabular-nums text-[11px] font-medium text-foreground">
                        {compact(row.totalTokens)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] tabular-nums text-muted-foreground">
                      <span>
                        {t("inputLabel")} {compact(row.inputTokens)}
                      </span>
                      <span>
                        {t("outputLabel")} {compact(row.outputTokens)}
                      </span>
                      {row.cacheReadTokens > 0 ? (
                        <span>
                          {t("cacheReadLabel")} {compact(row.cacheReadTokens)}
                          {rowCacheHit != null ? ` (${rowCacheHit}%)` : ""}
                        </span>
                      ) : null}
                      {row.cacheWriteTokens > 0 ? (
                        <span>
                          {t("cacheWriteLabel")} {compact(row.cacheWriteTokens)}
                        </span>
                      ) : null}
                      {row.reasoningTokens > 0 ? (
                        <span>
                          {t("reasoningLabel")} {compact(row.reasoningTokens)}
                        </span>
                      ) : null}
                      {row.avgTtftMs > 0 ? (
                        <span>
                          {t("ttftLabel")} {formatDuration(row.avgTtftMs)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : null}

          {resolvedTab === "tools" && byTool.length > 0 ? (
            <div className="divide-y divide-border/60 rounded-md border bg-background/50">
              {byTool.map((tool) => {
                const rate =
                  tool.calls > 0
                    ? Math.round((tool.successCalls / tool.calls) * 100)
                    : 100
                return (
                  <div
                    key={`${tool.toolName}:${tool.agent}`}
                    className="flex items-center gap-2 px-2.5 py-1.5 text-xs"
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
                      {tool.toolName}
                    </span>
                    <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                      {t("toolCalls", { count: tool.calls })}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 tabular-nums text-[10px]",
                        rate < 100 ? "text-yellow-500" : "text-muted-foreground"
                      )}
                    >
                      {rate}%
                    </span>
                    <span className="w-12 shrink-0 text-right tabular-nums text-[10px] text-muted-foreground">
                      {formatDuration(tool.avgDurationMs)}
                    </span>
                  </div>
                )
              })}
            </div>
          ) : null}

          {resolvedTab === "recent" && recent.length > 0 ? (
            <div className="max-h-56 divide-y divide-border/60 overflow-y-auto rounded-md border bg-background/50">
              {recent.map((ev) => (
                <div
                  key={ev.id}
                  className="flex items-center gap-2 px-2.5 py-1.5 text-[11px]"
                >
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                    {formatTime(ev.createdAtMs)}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded px-1 py-0.5 text-[10px]",
                      ev.kind === "tool"
                        ? "bg-secondary text-secondary-foreground"
                        : "bg-muted text-foreground"
                    )}
                  >
                    {ev.kind === "tool" ? t("kindTool") : t("kindRequest")}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                    {ev.kind === "tool" ? ev.toolName : ev.model}
                    {ev.reasoningEffort ? (
                      <span className="ml-1 text-[10px] text-muted-foreground">
                        · {ev.reasoningEffort}
                      </span>
                    ) : null}
                  </span>
                  {ev.kind === "request" ? (
                    <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">
                      {compact(ev.inputTokens)}/{compact(ev.cacheReadTokens)}/
                      {compact(ev.outputTokens)}
                    </span>
                  ) : !ev.success ? (
                    <span className="shrink-0 text-[10px] text-red-400">
                      {t("failed")}
                    </span>
                  ) : null}
                  <span className="w-11 shrink-0 text-right tabular-nums text-[10px] text-muted-foreground">
                    {formatDuration(ev.durationMs)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
