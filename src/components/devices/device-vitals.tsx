"use client"

/** 设备的资源读数与图标：空间栏的卡片和设备页的设备条共用。 */
import { useTranslations } from "next-intl"
import {
  CPU_THRESHOLDS,
  DISK_THRESHOLDS,
  MEM_THRESHOLDS,
  percentOf,
  primaryDisk,
  type MetricThresholds,
} from "@/components/devices/device-health"
import { DeviceOsIcon } from "@/components/devices/device-os-icon"
import { MetricRing } from "@/components/devices/metric-ring"
import { formatBytes } from "@/components/devices/probe-format"
import type { DeviceStats } from "@/lib/transport/device"
import { cn } from "@/lib/utils"
import { useDeviceMetricsStore } from "@/stores/device-metrics-store"

/** 用量对：两个数同一单位，单位只写一次（`6.3/16.7 G`）。 */
export function usagePair(used: number, total: number): string {
  const [amount, unit = "B"] = formatBytes(total).split(" ")
  const scale = total / (parseFloat(amount) || 1)
  const value = total > 0 ? used / scale : 0
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))}/${Number(amount)} ${unit[0]}`
}

interface Metric {
  id: "cpu" | "mem" | "disk"
  percent: number
  usage: string
  thresholds: MetricThresholds
  color: string
}

function metricsOf(
  stats: DeviceStats,
  cores: (count: number) => string
): Metric[] {
  const disk = primaryDisk(stats.disks)
  return [
    {
      id: "cpu",
      percent: stats.cpu.percent,
      usage: cores(stats.cpu.cores),
      thresholds: CPU_THRESHOLDS,
      color: "text-metric-cpu",
    },
    {
      id: "mem",
      percent: percentOf(stats.memory.used, stats.memory.total),
      usage: usagePair(stats.memory.used, stats.memory.total),
      thresholds: MEM_THRESHOLDS,
      color: "text-metric-mem",
    },
    ...(disk
      ? [
          {
            id: "disk" as const,
            percent: percentOf(disk.used, disk.total),
            usage: usagePair(disk.used, disk.total),
            thresholds: DISK_THRESHOLDS,
            color: "text-metric-disk",
          },
        ]
      : []),
  ]
}

/** 这台设备的指标；离线或还没采到为 null。各处自己订阅，采样只重画圆盘，不惊动项目列表。 */
export function useDeviceMetrics(deviceId: number, offline: boolean) {
  const t = useTranslations("Folder.sidebar.devices.metrics")
  const stats = useDeviceMetricsStore((state) => state.byId[deviceId]?.stats)
  if (!stats || offline) return null
  return metricsOf(stats, (count) => t("cores", { count })).map((metric) => ({
    ...metric,
    label: t(metric.id),
    title: `${t(metric.id)} ${Math.round(metric.percent)}% · ${metric.usage}`,
  }))
}

/** 设备图标：系统的标志，外圈是负载（一分钟负载 ÷ 核数）；没有负载数据的系统没有外圈。 */
export function DeviceIcon({
  deviceId,
  os,
  offline,
}: {
  deviceId?: number
  os?: string | null
  offline: boolean
}) {
  const t = useTranslations("Folder.sidebar.devices.metrics")
  const stats = useDeviceMetricsStore((state) =>
    deviceId == null ? undefined : state.byId[deviceId]?.stats
  )
  const load = offline ? null : stats?.load?.[0]
  const cores = Math.max(1, stats?.cpu.cores ?? 1)
  return (
    <span className="relative grid size-9 shrink-0 place-items-center">
      <span
        className={cn(
          "grid size-[1.625rem] place-items-center rounded-full bg-sidebar-foreground/8",
          offline && "opacity-60 grayscale"
        )}
      >
        <DeviceOsIcon os={stats?.os ?? os} className="size-[1rem]" />
      </span>
      {load != null ? (
        <MetricRing
          percent={(load / cores) * 100}
          thresholds={CPU_THRESHOLDS}
          color="text-success"
          title={`${t("load")} ${load.toFixed(2)} · ${t("cores", { count: cores })}`}
          className="absolute! inset-0"
          strokeWidth={7}
        />
      ) : null}
    </span>
  )
}
