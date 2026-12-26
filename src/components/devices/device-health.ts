import type { DeviceStats } from "@/lib/transport/device"

/** 单个指标的四档负载等级。 */
export type HealthLevel = "ok" | "busy" | "strained" | "critical"

/** 指标阈值定义（百分比，0..100）。 */
export interface MetricThresholds {
  busy: number
  strained: number
  critical: number
}

export const CPU_THRESHOLDS: MetricThresholds = {
  busy: 70,
  strained: 85,
  critical: 95,
}

export const MEM_THRESHOLDS: MetricThresholds = {
  busy: 75,
  strained: 88,
  critical: 95,
}

export const DISK_THRESHOLDS: MetricThresholds = {
  busy: 80,
  strained: 90,
  critical: 95,
}

export function percentOf(used: number, total: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0
  return Math.min(100, Math.max(0, (used / total) * 100))
}

/** 代表这台设备的硬盘：系统盘，没有就取占用最高的。 */
export function primaryDisk(disks: DeviceStats["disks"]) {
  return (
    disks.find((disk) => disk.mount === "/" || disk.mount === "C:\\") ??
    disks.reduce<DeviceStats["disks"][number] | null>(
      (best, disk) =>
        !best ||
        percentOf(disk.used, disk.total) > percentOf(best.used, best.total)
          ? disk
          : best,
      null
    )
  )
}

export function levelOf(
  pct: number,
  thresholds: MetricThresholds
): HealthLevel {
  if (!Number.isFinite(pct)) return "ok"
  if (pct >= thresholds.critical) return "critical"
  if (pct >= thresholds.strained) return "strained"
  if (pct >= thresholds.busy) return "busy"
  return "ok"
}

/** 结构化相对时长，便于交由 i18n 渲染。 */
export type RelativeAge =
  | { unit: "justNow" }
  | { unit: "seconds"; value: number }
  | { unit: "minutes"; value: number }
  | { unit: "hours"; value: number; minutes: number }
  | { unit: "days"; value: number; hours: number }

export function toRelativeAge(ageMs: number): RelativeAge {
  const safe = Math.max(0, Math.floor(ageMs / 1000))
  if (safe < 5) return { unit: "justNow" }
  if (safe < 60) return { unit: "seconds", value: safe }
  const mins = Math.floor(safe / 60)
  if (mins < 60) return { unit: "minutes", value: mins }
  const hours = Math.floor(mins / 60)
  if (hours < 24) return { unit: "hours", value: hours, minutes: mins % 60 }
  const days = Math.floor(hours / 24)
  return { unit: "days", value: days, hours: hours % 24 }
}
