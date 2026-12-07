import type { DeviceStats } from "@/lib/transport/device"

/** 设备或单指标的健康等级。 */
export type HealthLevel = "ok" | "busy" | "strained" | "critical" | "offline"

/** 在线时的四档负载等级。 */
export type ActiveHealthLevel = Exclude<HealthLevel, "offline">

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

const LEVEL_RANK: Record<HealthLevel, number> = {
  offline: -1,
  ok: 0,
  busy: 1,
  strained: 2,
  critical: 3,
}

export interface HealthReason {
  metric: "cpu" | "memory" | "disk"
  level: Exclude<ActiveHealthLevel, "ok">
  value: number
  threshold: number
}

export interface DeviceHealthSummary {
  level: HealthLevel
  cpuLevel: ActiveHealthLevel
  memLevel: ActiveHealthLevel
  diskLevel: ActiveHealthLevel
  memPct: number
  maxDiskPct: number | null
  /** 按严重度降序排列的非正常项，OK 或离线时为空。 */
  reasons: HealthReason[]
}

export function percentOf(used: number, total: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0
  return Math.min(100, Math.max(0, (used / total) * 100))
}

export function levelOf(
  pct: number,
  thresholds: MetricThresholds
): ActiveHealthLevel {
  if (!Number.isFinite(pct)) return "ok"
  if (pct >= thresholds.critical) return "critical"
  if (pct >= thresholds.strained) return "strained"
  if (pct >= thresholds.busy) return "busy"
  return "ok"
}

export function thresholdFor(
  level: Exclude<ActiveHealthLevel, "ok">,
  thresholds: MetricThresholds
): number {
  return thresholds[level]
}

export function maxActiveLevel(
  ...levels: ActiveHealthLevel[]
): ActiveHealthLevel {
  let worst: ActiveHealthLevel = "ok"
  for (const level of levels) {
    if (LEVEL_RANK[level] > LEVEL_RANK[worst]) {
      worst = level
    }
  }
  return worst
}

/**
 * 计算一台设备的综合健康度与可解释原因。
 * 离线状态优先返回 `offline`，但仍保留最后一份快照的单指标百分比供界面展示现场。
 */
export function evaluateDeviceHealth(
  stats: DeviceStats | null | undefined,
  offline: boolean
): DeviceHealthSummary {
  if (!stats) {
    return {
      level: offline ? "offline" : "ok",
      cpuLevel: "ok",
      memLevel: "ok",
      diskLevel: "ok",
      memPct: 0,
      maxDiskPct: null,
      reasons: [],
    }
  }

  const cpuPct = stats.cpu.percent
  const memPct = percentOf(stats.memory.used, stats.memory.total)
  const maxDiskPct =
    stats.disks.length > 0
      ? stats.disks.reduce(
          (acc, disk) => Math.max(acc, percentOf(disk.used, disk.total)),
          0
        )
      : null

  const cpuLevel = levelOf(cpuPct, CPU_THRESHOLDS)
  const memLevel = levelOf(memPct, MEM_THRESHOLDS)
  const diskLevel =
    maxDiskPct != null ? levelOf(maxDiskPct, DISK_THRESHOLDS) : "ok"

  const activeLevel = maxActiveLevel(cpuLevel, memLevel, diskLevel)

  const reasons: HealthReason[] = []
  if (!offline) {
    if (cpuLevel !== "ok") {
      reasons.push({
        metric: "cpu",
        level: cpuLevel,
        value: cpuPct,
        threshold: thresholdFor(cpuLevel, CPU_THRESHOLDS),
      })
    }
    if (memLevel !== "ok") {
      reasons.push({
        metric: "memory",
        level: memLevel,
        value: memPct,
        threshold: thresholdFor(memLevel, MEM_THRESHOLDS),
      })
    }
    if (diskLevel !== "ok" && maxDiskPct != null) {
      reasons.push({
        metric: "disk",
        level: diskLevel,
        value: maxDiskPct,
        threshold: thresholdFor(diskLevel, DISK_THRESHOLDS),
      })
    }
    reasons.sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level])
  }

  return {
    level: offline ? "offline" : activeLevel,
    cpuLevel,
    memLevel,
    diskLevel,
    memPct,
    maxDiskPct,
    reasons,
  }
}

/** 1~4 格信号条亮灯数量（离线为 0）。 */
export function levelPipsCount(level: HealthLevel): number {
  switch (level) {
    case "ok":
      return 1
    case "busy":
      return 2
    case "strained":
      return 3
    case "critical":
      return 4
    case "offline":
      return 0
  }
}

/** 状态标签/信号格/图标的语义色。 */
export function levelToneClass(level: HealthLevel): string {
  switch (level) {
    case "ok":
      return "text-emerald-600 dark:text-emerald-400"
    case "busy":
      return "text-amber-600 dark:text-amber-400"
    case "strained":
      return "text-orange-600 dark:text-orange-400"
    case "critical":
      return "text-destructive"
    case "offline":
      return "text-muted-foreground"
  }
}

/**
 * 大号指标数字的文字色：OK 保持普通前景色以减少视觉噪音，Busy 及以上才染色。
 */
export function metricValueToneClass(level: HealthLevel): string {
  if (level === "ok") return "text-foreground"
  return levelToneClass(level)
}

/** 进度条填充色。 */
export function levelBarClass(level: HealthLevel): string {
  switch (level) {
    case "ok":
      return "bg-emerald-500"
    case "busy":
      return "bg-amber-500"
    case "strained":
      return "bg-orange-500"
    case "critical":
      return "bg-destructive"
    case "offline":
      return "bg-muted-foreground/40"
  }
}

/** 状态圆点色。 */
export function levelDotClass(level: HealthLevel): string {
  switch (level) {
    case "ok":
      return "bg-emerald-500"
    case "busy":
      return "bg-amber-500"
    case "strained":
      return "bg-orange-500"
    case "critical":
      return "bg-destructive"
    case "offline":
      return "bg-muted-foreground/40"
  }
}

/** SVG 图表使用的 CSS 颜色值（在亮/暗色下均有足够辨识度）。 */
export const LEVEL_STROKE_COLORS: Record<ActiveHealthLevel, string> = {
  ok: "#22c55e",
  busy: "#eab308",
  strained: "#f97316",
  critical: "#ef4444",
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
