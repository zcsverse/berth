import type { PricePeriod } from "@/lib/devices"

/** 识别到的操作系统图标类型。 */
export type OsKind =
  | "ubuntu"
  | "debian"
  | "centos"
  | "alpine"
  | "arch"
  | "macos"
  | "windows"
  | "linux"

/** 到期状态分级。 */
export type ExpiryLevel = "expired" | "warning" | "notice" | "ok"

/**
 * 将两位 ISO 3166-1 国家/地区码（如 `US`/`HK`/`JP`/`CN`/`SG`/`DE`）转换为国旗 Emoji。
 * 非法或空字符串返回 `null`。
 */
export function regionFlag(code?: string | null): string | null {
  if (!code) return null
  const upper = code.trim().toUpperCase()
  if (!/^[A-Z]{2}$/.test(upper)) return null
  const a = upper.charCodeAt(0) - 65 + 0x1f1e6
  const b = upper.charCodeAt(1) - 65 + 0x1f1e6
  return String.fromCodePoint(a, b)
}

/** 从 `stats.os` 或 `local.os` 字符串识别操作系统图标类型。 */
export function detectOsKind(os?: string | null): OsKind {
  const lower = (os ?? "").toLowerCase()
  if (lower.includes("ubuntu")) return "ubuntu"
  if (lower.includes("debian")) return "debian"
  if (
    lower.includes("centos") ||
    lower.includes("rocky") ||
    lower.includes("alma") ||
    lower.includes("rhel") ||
    lower.includes("red hat") ||
    lower.includes("fedora")
  ) {
    return "centos"
  }
  if (lower.includes("alpine")) return "alpine"
  if (lower.includes("arch") || lower.includes("manjaro")) return "arch"
  if (
    lower.includes("macos") ||
    lower.includes("darwin") ||
    lower.includes("mac os")
  ) {
    return "macos"
  }
  if (lower.includes("win")) return "windows"
  return "linux"
}

/**
 * 计算到期日期（`YYYY-MM-DD`）距离今天的剩余天数。
 * 当天为 0，已过期为负数，非法日期返回 `null`。
 */
export function daysUntilExpiry(
  expiresAt?: string | null,
  now: Date = new Date()
): number | null {
  if (!expiresAt) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiresAt.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const targetUtc = Date.UTC(year, month - 1, day)
  const verify = new Date(targetUtc)
  if (
    verify.getUTCFullYear() !== year ||
    verify.getUTCMonth() !== month - 1 ||
    verify.getUTCDate() !== day
  ) {
    return null
  }
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((targetUtc - todayUtc) / 86_400_000)
}

/** 到期剩余天数分级：`<= 0` 已过期，`<= 7` 危急临期，`<= 30` 近期提醒，`> 30` 正常。 */
export function expiryLevel(days: number | null): ExpiryLevel {
  if (days == null) return "ok"
  if (days <= 0) return "expired"
  if (days <= 7) return "warning"
  if (days <= 30) return "notice"
  return "ok"
}

/** 格式化价格标签，如 `USD 5.49/月`、`¥39/月`、`EUR 4.5/年`。 */
export function formatPriceTag(
  amount: number | null | undefined,
  currency: string | null | undefined,
  period: PricePeriod | null | undefined,
  periodLabels: Record<PricePeriod, string>
): string | null {
  if (amount == null || !Number.isFinite(amount) || amount < 0) return null
  const formattedAmount = Number.isInteger(amount)
    ? String(amount)
    : Number(amount.toFixed(2)).toString()
  const cur = (currency ?? "USD").trim().toUpperCase()
  const prefix =
    cur === "CNY" || cur === "RMB"
      ? `¥${formattedAmount}`
      : `${cur} ${formattedAmount}`
  const p = period ?? "month"
  const suffix = periodLabels[p]
  if (p === "onetime") {
    return suffix ? `${prefix} · ${suffix}` : prefix
  }
  return suffix ? `${prefix}/${suffix}` : prefix
}

/** 延迟色块颜色类：丢包红、`< 80ms` 绿、`80..200ms` 黄、`>= 200ms` 橙红。 */
export function rttBlockClass(rttMs: number | null): string {
  if (rttMs == null) return "bg-destructive/85"
  if (rttMs < 80) return "bg-emerald-500"
  if (rttMs < 200) return "bg-amber-500"
  return "bg-orange-500"
}

/** 延迟数值文字颜色类。 */
export function rttToneClass(rttMs: number | null): string {
  if (rttMs == null) return "text-destructive"
  if (rttMs < 80) return "text-emerald-600 dark:text-emerald-400"
  if (rttMs < 200) return "text-amber-600 dark:text-amber-400"
  return "text-orange-600 dark:text-orange-400"
}

/** 丢包色块颜色类：通为绿，丢包为红。 */
export function lossBlockClass(rttMs: number | null): string {
  return rttMs == null ? "bg-destructive/85" : "bg-emerald-500/85"
}

/** 流量配额进度条颜色类。 */
export function quotaBarClass(usedPct: number): string {
  if (usedPct >= 95) return "bg-destructive"
  if (usedPct >= 85) return "bg-orange-500"
  if (usedPct >= 70) return "bg-amber-500"
  return "bg-emerald-500"
}

/** 字节数按 GB / TB 拆分，便于前端表单编辑。 */
export function splitBytesToQuotaInput(bytes?: number | null): {
  value: string
  unit: "GB" | "TB"
} {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) {
    return { value: "", unit: "GB" }
  }
  const TB = 1024 ** 4
  const GB = 1024 ** 3
  if (bytes >= TB && bytes % TB === 0) {
    return { value: String(bytes / TB), unit: "TB" }
  }
  if (bytes >= TB) {
    return { value: Number((bytes / TB).toFixed(2)).toString(), unit: "TB" }
  }
  return { value: Number((bytes / GB).toFixed(2)).toString(), unit: "GB" }
}

/** 表单中的 GB / TB 数值转为字节数。 */
export function quotaInputToBytes(
  rawValue: string,
  unit: "GB" | "TB"
): number | undefined {
  const num = Number(rawValue.trim())
  if (!Number.isFinite(num) || num <= 0) return undefined
  const factor = unit === "TB" ? 1024 ** 4 : 1024 ** 3
  return Math.round(num * factor)
}

/** 紧凑字节格式化（与概览页风格一致）。 */
export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let v = Math.max(0, n)
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

/** 格式化采样时刻 `HH:MM:SS`。 */
export function formatSampleTime(atMs: number): string {
  const d = new Date(atMs)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
