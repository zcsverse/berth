"use client"

import { useMemo, type ReactNode } from "react"
import { BarChart2, Eye, SlidersHorizontal } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  CPU_THRESHOLDS,
  DISK_THRESHOLDS,
  levelBarClass,
  levelOf,
  MEM_THRESHOLDS,
  metricValueToneClass,
  percentOf,
} from "@/components/devices/device-health"
import { DeviceOsIcon } from "@/components/devices/device-os-icon"
import {
  daysUntilExpiry,
  expiryLevel,
  formatBytes,
  formatPriceTag,
  formatSampleTime,
  lossBlockClass,
  quotaBarClass,
  regionFlag,
  rttBlockClass,
  rttToneClass,
} from "@/components/devices/probe-format"
import type {
  DeviceProbeConfig,
  MeshPath,
  MonitorProbeSnapshot,
  PricePeriod,
  ProbeSnapshot,
} from "@/lib/devices"
import type { DeviceStats } from "@/lib/transport/device"
import { cn } from "@/lib/utils"

export function MeshPathBadge({ path }: { path?: MeshPath }) {
  const t = useTranslations("Folder.devicesPanel")
  if (!path) return null
  return (
    <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-normal text-muted-foreground">
      {t(path === "direct" ? "meshDirect" : "meshRelay")}
    </span>
  )
}

export interface DeviceProbeCardProps {
  name: string
  subtitle?: ReactNode
  meshPath?: MeshPath
  isLocal?: boolean
  selected: boolean
  dotClass: string
  os?: string | null
  stats?: DeviceStats | null
  rxBps?: number
  txBps?: number
  probeConfig?: DeviceProbeConfig | null
  probeSnapshot?: ProbeSnapshot | null
  onSelect: () => void
  onOpenDetail: () => void
  onOpenConfig?: () => void
}

function fmtRate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "0 B/s"
  return `${formatBytes(bps)}/s`
}

function fmtUptimeDays(
  secs: number | null | undefined,
  daysLabel: (n: number) => string,
  hoursLabel: (n: number) => string
): string | null {
  if (secs == null || secs <= 0) return null
  const days = Math.floor(secs / 86400)
  if (days > 0) return daysLabel(days)
  const hours = Math.max(1, Math.floor(secs / 3600))
  return hoursLabel(hours)
}

/** 分段进度条（支持硬件资源与流量配额高密度展示）。 */
function SegmentedBar({
  percent,
  barClass,
  segments = 14,
}: {
  percent: number
  barClass: string
  segments?: number
}) {
  const filled = Math.round(
    (Math.min(100, Math.max(0, percent)) / 100) * segments
  )
  return (
    <div className="flex gap-[2px]">
      {Array.from({ length: segments }, (_, idx) => (
        <span
          key={idx}
          className={cn(
            "h-1.5 flex-1 rounded-[1px]",
            idx < filled ? barClass : "bg-muted"
          )}
        />
      ))}
    </div>
  )
}

/** 单个 TCPing 探测目标的双色块历史条（左：延迟色块，右：丢包色块）。 */
function MonitorStripRow({
  monitor,
  lossLabel,
  timeoutLabel,
}: {
  monitor: MonitorProbeSnapshot
  lossLabel: string
  timeoutLabel: string
}) {
  const slots = 30
  const samples = monitor.samples.slice(-slots)
  const padCount = Math.max(0, slots - samples.length)

  return (
    <div className="grid grid-cols-1 gap-1.5 py-1 sm:grid-cols-2 sm:items-center sm:gap-2.5">
      {/* 左侧：目标名 + 最新延迟 + 30 格延迟色块条 */}
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          className="w-14 shrink-0 truncate text-[11px] font-medium text-foreground"
          title={`${monitor.name} (${monitor.host}:${monitor.port})`}
        >
          {monitor.name}
        </span>
        <span
          className={cn(
            "w-12 shrink-0 text-right font-mono text-[11px] tabular-nums",
            rttToneClass(monitor.latestRttMs)
          )}
        >
          {monitor.latestRttMs != null
            ? `${monitor.latestRttMs}ms`
            : timeoutLabel}
        </span>
        <div className="flex min-w-0 flex-1 items-center gap-[1.5px]">
          {Array.from({ length: padCount }, (_, idx) => (
            <span
              key={`pad-rtt-${idx}`}
              className="h-2.5 flex-1 rounded-[1px] bg-muted/40"
            />
          ))}
          {samples.map((sample, idx) => (
            <span
              key={`rtt-${sample.at}-${idx}`}
              title={`${formatSampleTime(sample.at)} · ${
                sample.rttMs != null ? `${sample.rttMs} ms` : timeoutLabel
              }`}
              className={cn(
                "h-2.5 flex-1 rounded-[1px] transition-opacity hover:opacity-80",
                rttBlockClass(sample.rttMs)
              )}
            />
          ))}
        </div>
      </div>

      {/* 右侧：丢包率 + 30 格丢包色块条 */}
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="w-10 shrink-0 text-[11px] text-muted-foreground sm:text-right">
          {lossLabel}
        </span>
        <span
          className={cn(
            "w-11 shrink-0 text-right font-mono text-[11px] tabular-nums",
            monitor.lossPercent > 0
              ? monitor.lossPercent >= 10
                ? "text-destructive"
                : "text-amber-600 dark:text-amber-400"
              : "text-emerald-600 dark:text-emerald-400"
          )}
        >
          {monitor.lossPercent.toFixed(1)}%
        </span>
        <div className="flex min-w-0 flex-1 items-center gap-[1.5px]">
          {Array.from({ length: padCount }, (_, idx) => (
            <span
              key={`pad-loss-${idx}`}
              className="h-2.5 flex-1 rounded-[1px] bg-muted/40"
            />
          ))}
          {samples.map((sample, idx) => (
            <span
              key={`loss-${sample.at}-${idx}`}
              title={`${formatSampleTime(sample.at)} · ${
                sample.rttMs != null ? `${sample.rttMs} ms` : timeoutLabel
              }`}
              className={cn(
                "h-2.5 flex-1 rounded-[1px] transition-opacity hover:opacity-80",
                lossBlockClass(sample.rttMs)
              )}
            />
          ))}
        </div>
      </div>
    </div>
  )
}

/**
 * 单台设备的探针卡片（用于总览区多设备并排网格）：
 * 头部身份 + 备注条 + 2×2 硬件资源分段条 + 实时/累计网络 + 月流量配额条 + TCPing 双色块历史条 + 底部资产栏。
 * 未配置项不显示，不留空占位。
 */
export function DeviceProbeCard({
  name,
  subtitle,
  meshPath,
  isLocal = false,
  selected,
  dotClass,
  os,
  stats,
  rxBps = 0,
  txBps = 0,
  probeConfig,
  probeSnapshot,
  onSelect,
  onOpenDetail,
  onOpenConfig,
}: DeviceProbeCardProps) {
  const t = useTranslations("Folder.devicesPanel")

  const periodLabels = useMemo<Record<PricePeriod, string>>(
    () => ({
      month: t("probe.periodMonth"),
      quarter: t("probe.periodQuarter"),
      year: t("probe.periodYear"),
      onetime: t("probe.periodOnetime"),
    }),
    [t]
  )

  const meta = probeConfig?.meta
  const flag = regionFlag(meta?.region)
  const note = meta?.note?.trim() || null
  const expiryDays = daysUntilExpiry(meta?.expiresAt)
  const expLv = expiryLevel(expiryDays)
  const priceTag = formatPriceTag(
    meta?.priceAmount,
    meta?.priceCurrency,
    meta?.pricePeriod,
    periodLabels
  )

  // 主磁盘（优先根挂载点，否则最大占用盘）
  const primaryDisk = useMemo(() => {
    if (!stats || stats.disks.length === 0) return null
    const root = stats.disks.find((d) => d.mount === "/" || d.mount === "C:\\")
    if (root) return root
    return stats.disks.reduce((best, cur) =>
      percentOf(cur.used, cur.total) > percentOf(best.used, best.total)
        ? cur
        : best
    )
  }, [stats])

  // 月流量配额：仅在配置了 limitBytes > 0 时渲染
  const trafficQuota = useMemo(() => {
    const cfgTraffic = probeConfig?.traffic
    if (!cfgTraffic || !cfgTraffic.limitBytes || cfgTraffic.limitBytes <= 0) {
      return null
    }
    const snap = probeSnapshot?.traffic
    const limitBytes = snap?.limitBytes ?? cfgTraffic.limitBytes
    const usedBytes = snap?.usedBytes ?? 0
    const remainingBytes =
      snap?.remainingBytes ?? Math.max(0, limitBytes - usedBytes)
    const usedPct = percentOf(usedBytes, limitBytes)
    return {
      usedBytes,
      limitBytes,
      remainingBytes,
      usedPct,
      daysUntilReset: snap?.daysUntilReset ?? null,
    }
  }, [probeConfig?.traffic, probeSnapshot?.traffic])

  // 有样本的探测目标才渲染双色块历史条
  const activeMonitors = useMemo(
    () =>
      (probeSnapshot?.monitors ?? []).filter(
        (m) => m.samples && m.samples.length > 0
      ),
    [probeSnapshot?.monitors]
  )

  const uptimeText = fmtUptimeDays(
    stats?.uptime,
    (days) => t("probe.onlineDays", { count: days }),
    (hours) => t("probe.onlineHours", { count: hours })
  )

  const cpuPct = stats?.cpu.percent ?? 0
  const cpuLv = levelOf(cpuPct, CPU_THRESHOLDS)
  const memPct = stats ? percentOf(stats.memory.used, stats.memory.total) : 0
  const memLv = levelOf(memPct, MEM_THRESHOLDS)
  const diskPct = primaryDisk
    ? percentOf(primaryDisk.used, primaryDisk.total)
    : 0
  const diskLv = levelOf(diskPct, DISK_THRESHOLDS)
  const load1 = stats?.load ? stats.load[0] : null
  const loadPct =
    load1 != null && stats
      ? Math.min(100, (load1 / Math.max(1, stats.cpu.cores)) * 100)
      : 0
  const loadLv = levelOf(loadPct, CPU_THRESHOLDS)

  const hasFooter = Boolean(uptimeText || expiryDays != null || priceTag)

  return (
    <div
      onClick={onSelect}
      className={cn(
        "flex cursor-pointer flex-col gap-2.5 rounded-md border bg-card/50 p-3 transition-colors hover:bg-accent/25",
        selected
          ? "border-primary/70 ring-1 ring-primary/30"
          : "border-border/60"
      )}
    >
      {/* 卡片头部：状态点 + 国旗 + 设备名 + 徽标 | 右侧：趋势详情、探针配置、OS 图标 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={cn("h-2 w-2 shrink-0 rounded-full", dotClass)} />
          {flag && (
            <span
              className="shrink-0 text-sm leading-none"
              title={meta?.region}
            >
              {flag}
            </span>
          )}
          <span className="truncate text-xs font-semibold text-foreground">
            {name}
          </span>
          <MeshPathBadge path={meshPath} />
          {isLocal && (
            <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
              {t("local")}
            </span>
          )}
          {probeConfig?.isWatcher && (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary">
              <Eye className="h-2.5 w-2.5" />
              {t("probe.watcher")}
            </span>
          )}
        </div>

        <div
          className="flex shrink-0 items-center gap-1"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            title={t("tabs.monitor")}
            aria-label={t("tabs.monitor")}
            onClick={onOpenDetail}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <BarChart2 className="h-3.5 w-3.5" />
          </button>
          {onOpenConfig && (
            <button
              type="button"
              title={t("probe.config")}
              aria-label={t("probe.config")}
              onClick={onOpenConfig}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
          )}
          <span className="pl-0.5">
            <DeviceOsIcon os={stats?.os ?? os} />
          </span>
        </div>
      </div>

      {/* 备注条 */}
      {note && (
        <div className="truncate border-l-2 border-primary/60 pl-2 text-[11px] text-muted-foreground">
          {note}
        </div>
      )}

      {/* 2×2 资源区：CPU / 内存 / 磁盘 / 负载 */}
      {stats ? (
        <div className="grid grid-cols-2 gap-x-3 gap-y-2">
          <div className="space-y-1">
            <div className="flex items-baseline justify-between gap-1 font-mono text-[11px] tabular-nums">
              <span className="text-muted-foreground">{t("cols.cpu")}</span>
              <span>
                <span
                  className={cn("font-medium", metricValueToneClass(cpuLv))}
                >
                  {cpuPct.toFixed(1)}%
                </span>
                <span className="ml-1 text-[10px] text-muted-foreground">
                  {stats.cpu.cores}c
                </span>
              </span>
            </div>
            <SegmentedBar percent={cpuPct} barClass={levelBarClass(cpuLv)} />
          </div>

          <div className="space-y-1">
            <div className="flex items-baseline justify-between gap-1 font-mono text-[11px] tabular-nums">
              <span className="text-muted-foreground">{t("cols.mem")}</span>
              <span className="truncate">
                <span
                  className={cn("font-medium", metricValueToneClass(memLv))}
                >
                  {memPct.toFixed(0)}%
                </span>
                <span className="ml-1 text-[10px] text-muted-foreground">
                  {formatBytes(stats.memory.used)}/
                  {formatBytes(stats.memory.total)}
                </span>
              </span>
            </div>
            <SegmentedBar percent={memPct} barClass={levelBarClass(memLv)} />
          </div>

          {primaryDisk && (
            <div className="space-y-1">
              <div className="flex items-baseline justify-between gap-1 font-mono text-[11px] tabular-nums">
                <span className="text-muted-foreground">{t("cols.disk")}</span>
                <span className="truncate">
                  <span
                    className={cn("font-medium", metricValueToneClass(diskLv))}
                  >
                    {diskPct.toFixed(0)}%
                  </span>
                  <span className="ml-1 text-[10px] text-muted-foreground">
                    {formatBytes(primaryDisk.used)}/
                    {formatBytes(primaryDisk.total)}
                  </span>
                </span>
              </div>
              <SegmentedBar
                percent={diskPct}
                barClass={levelBarClass(diskLv)}
              />
            </div>
          )}

          {load1 != null && (
            <div className="space-y-1">
              <div className="flex items-baseline justify-between gap-1 font-mono text-[11px] tabular-nums">
                <span className="text-muted-foreground">{t("cols.load")}</span>
                <span
                  className={cn("font-medium", metricValueToneClass(loadLv))}
                >
                  {load1.toFixed(2)}
                </span>
              </div>
              <SegmentedBar
                percent={loadPct}
                barClass={levelBarClass(loadLv)}
              />
            </div>
          )}
        </div>
      ) : (
        subtitle && (
          <div className="truncate font-mono text-[11px] text-muted-foreground">
            {subtitle}
          </div>
        )
      )}

      {/* 网络区：上行速率 + 累计出站 | 下行速率 + 累计入站 */}
      {stats && (
        <div className="grid grid-cols-2 gap-3 border-t border-border/40 pt-2 font-mono text-[11px] tabular-nums">
          <div className="flex items-baseline justify-between gap-1">
            <span className="text-foreground">↑ {fmtRate(txBps)}</span>
            <span className="text-[10px] text-muted-foreground">
              {t("probe.txTotal")} {formatBytes(stats.net.tx)}
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-1">
            <span className="text-foreground">↓ {fmtRate(rxBps)}</span>
            <span className="text-[10px] text-muted-foreground">
              {t("probe.rxTotal")} {formatBytes(stats.net.rx)}
            </span>
          </div>
        </div>
      )}

      {/* 月流量配额区 */}
      {trafficQuota && (
        <div className="space-y-1 border-t border-border/40 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-1.5 font-mono text-[11px] tabular-nums">
            <span className="text-muted-foreground">
              {t("probe.trafficRemaining", {
                remaining: formatBytes(trafficQuota.remainingBytes),
              })}
              {trafficQuota.daysUntilReset != null && (
                <>
                  {" · "}
                  {t("probe.resetInDays", {
                    days: trafficQuota.daysUntilReset,
                  })}
                </>
              )}
            </span>
            <span className="text-foreground">
              {formatBytes(trafficQuota.usedBytes)} /{" "}
              {formatBytes(trafficQuota.limitBytes)} (
              {trafficQuota.usedPct.toFixed(1)}%)
            </span>
          </div>
          <SegmentedBar
            percent={trafficQuota.usedPct}
            barClass={quotaBarClass(trafficQuota.usedPct)}
            segments={24}
          />
        </div>
      )}

      {/* TCPing 延迟 & 丢包双色块历史区 */}
      {activeMonitors.length > 0 && (
        <div className="divide-y divide-border/30 border-t border-border/40 pt-1">
          {activeMonitors.map((monitor) => (
            <MonitorStripRow
              key={monitor.id}
              monitor={monitor}
              lossLabel={t("probe.loss")}
              timeoutLabel={t("probe.timeout")}
            />
          ))}
        </div>
      )}

      {/* 底部栏：在线天数 | 到期倒计时 | 价格标签 */}
      {hasFooter && (
        <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-2 font-mono text-[11px] tabular-nums">
          <div className="flex flex-wrap items-center gap-2.5 text-muted-foreground">
            {uptimeText && <span>{uptimeText}</span>}
            {expiryDays != null && (
              <span
                className={cn(
                  expLv === "expired" && "font-medium text-destructive",
                  expLv === "warning" &&
                    "font-medium text-orange-600 dark:text-orange-400",
                  expLv === "notice" && "text-amber-600 dark:text-amber-400"
                )}
              >
                {expiryDays <= 0
                  ? t("probe.expired")
                  : t("probe.expiresInDays", { days: expiryDays })}
              </span>
            )}
          </div>
          {priceTag && (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">
              {priceTag}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
