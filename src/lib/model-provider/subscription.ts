import { getTransport } from "@/lib/transport"

export type CycleUnit = "day" | "week" | "month" | "year"

export interface BillingCycle {
  unit: CycleUnit
  interval: number
}

export type BillingMode = "subscription" | "quota_pack" | "pay_as_you_go"

export interface SubscriptionBilling {
  billingMode: BillingMode
  price?: number | null
  currency?: string | null
  cycle?: BillingCycle | null
  /** 本地日期 YYYY-MM-DD */
  expiresAt?: string | null
  autoRenew: boolean
  remindDaysBefore: number
}

export interface ManualResetCycle {
  unit: "hour" | "day" | "week" | "month"
  interval: number
  /** HH:MM */
  anchorTime?: string | null
  /** 周几 (1..7) 或 每月几号 (1..31) */
  anchorDay?: number | null
}

export interface QuotaResetConfig {
  manualCycle?: ManualResetCycle | null
  wasteAlertEnabled: boolean
  lowBalanceThreshold?: number | null
}

export interface ResetCard {
  id: string
  label: string
  remaining: number
  /** YYYY-MM-DD; null/undefined 表示永久有效 */
  expiresAt?: string | null
  remindDaysBefore: number
  lastUsedAt?: string | null
}

export interface ProviderSubscriptionPayload {
  subscription?: SubscriptionBilling | null
  quotaReset?: QuotaResetConfig | null
  resetCards: ResetCard[]
}

export interface ProviderAlertPrefs {
  osNotificationsEnabled: boolean
  dndEnabled: boolean
  dndStart: string
  dndEnd: string
}

export type AlertSeverity = "info" | "warning" | "critical"

export type AlertKind =
  | "expired"
  | "expiring_soon"
  | "reset_card_expired"
  | "reset_card_expiring"
  | "low_balance"
  | "waste_risk"

export interface ProviderAlert {
  targetKey: string
  displayName: string
  kind: AlertKind
  severity: AlertSeverity
  dedupeKey: string
  daysRemaining?: number | null
  autoRenew?: boolean
  cardLabel?: string | null
  cardRemaining?: number | null
  remainingPercent?: number | null
  resetInSecs?: number | null
  balanceRemaining?: number | null
  balanceUnit?: string | null
}

export interface TriggeredAlertNotification {
  alert: ProviderAlert
  title: string
  body: string
}

export interface ProviderAlertSnapshot {
  alerts: ProviderAlert[]
  prefs: ProviderAlertPrefs
  newlyTriggered: TriggeredAlertNotification[]
}

export async function listProviderSubscriptions(): Promise<
  Record<string, ProviderSubscriptionPayload>
> {
  return getTransport().call("list_provider_subscriptions")
}

export async function saveProviderSubscription(
  targetKey: string,
  payload: ProviderSubscriptionPayload
): Promise<ProviderSubscriptionPayload> {
  return getTransport().call("save_provider_subscription", {
    targetKey,
    payload,
  })
}

export async function renewProviderSubscription(
  targetKey: string
): Promise<ProviderSubscriptionPayload> {
  return getTransport().call("renew_provider_subscription", { targetKey })
}

export async function consumeProviderResetCard(
  targetKey: string,
  cardId: string,
  delta: number
): Promise<ProviderSubscriptionPayload> {
  return getTransport().call("consume_provider_reset_card", {
    targetKey,
    cardId,
    delta,
  })
}

export async function evaluateProviderAlerts(
  triggerNotifications = false
): Promise<ProviderAlertSnapshot> {
  return getTransport().call("evaluate_provider_alerts", {
    triggerNotifications,
  })
}

export async function setProviderAlertPrefs(
  prefs: ProviderAlertPrefs
): Promise<ProviderAlertPrefs> {
  return getTransport().call("set_provider_alert_prefs", { prefs })
}

export async function sendDesktopNotification(
  title: string,
  body: string
): Promise<void> {
  await getTransport().call("send_notification", { title, body })
}

/** 构造空订阅载荷。 */
export function emptySubscriptionPayload(): ProviderSubscriptionPayload {
  return {
    subscription: null,
    quotaReset: null,
    resetCards: [],
  }
}

/** 计算 YYYY-MM-DD 距离今天（本地日期）的天数；非法返回 null。 */
export function daysUntilYmd(
  ymd?: string | null,
  now: Date = new Date()
): number | null {
  if (!ymd) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim())
  if (!match) return null
  const target = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3])
  )
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((target.getTime() - today.getTime()) / (24 * 3600 * 1000))
}

/** 将周期订阅折算为月成本（按币种分别汇总，不做联网汇率换算）。 */
export function monthlyEquivalentByCurrency(
  subscriptions: Record<string, ProviderSubscriptionPayload>
): Array<{ currency: string; monthlyAmount: number }> {
  const totals = new Map<string, number>()
  for (const payload of Object.values(subscriptions)) {
    const sub = payload.subscription
    if (!sub || sub.billingMode === "pay_as_you_go") continue
    const price = Number(sub.price)
    if (!Number.isFinite(price) || price <= 0) continue
    const cycle = sub.cycle ?? { unit: "month" as const, interval: 1 }
    const interval = Math.max(1, cycle.interval || 1)
    let monthly = price
    if (cycle.unit === "day") {
      monthly = (price / interval) * 30
    } else if (cycle.unit === "week") {
      monthly = (price / interval) * (30 / 7)
    } else if (cycle.unit === "month") {
      monthly = price / interval
    } else if (cycle.unit === "year") {
      monthly = price / (interval * 12)
    }
    const currency = (sub.currency?.trim() || "USD").toUpperCase()
    totals.set(currency, (totals.get(currency) ?? 0) + monthly)
  }
  return Array.from(totals.entries())
    .map(([currency, monthlyAmount]) => ({
      currency,
      monthlyAmount: Math.round(monthlyAmount * 100) / 100,
    }))
    .sort((a, b) => a.currency.localeCompare(b.currency))
}

/** 计算无 API 手动重置周期的下一次重置时间（Unix 秒）。 */
export function nextManualResetTimestamp(
  cycle?: ManualResetCycle | null,
  now: Date = new Date()
): number | null {
  if (!cycle) return null
  const interval = Math.max(1, cycle.interval || 1)
  const [anchorH, anchorM] = (cycle.anchorTime || "00:00")
    .split(":")
    .map((v) => Number(v) || 0)

  if (cycle.unit === "hour") {
    const stepMs = interval * 3600 * 1000
    const nextMs = Math.ceil((now.getTime() + 1000) / stepMs) * stepMs
    return Math.floor(nextMs / 1000)
  }

  if (cycle.unit === "day") {
    const candidate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      anchorH,
      anchorM,
      0,
      0
    )
    if (candidate.getTime() <= now.getTime()) {
      candidate.setDate(candidate.getDate() + interval)
    }
    return Math.floor(candidate.getTime() / 1000)
  }

  if (cycle.unit === "week") {
    const targetDow = Math.min(7, Math.max(1, cycle.anchorDay ?? 1)) // 1=Mon..7=Sun
    const currentDow = now.getDay() === 0 ? 7 : now.getDay()
    const diff = targetDow - currentDow
    const candidate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + diff,
      anchorH,
      anchorM,
      0,
      0
    )
    if (candidate.getTime() <= now.getTime()) {
      candidate.setDate(candidate.getDate() + 7 * interval)
    }
    return Math.floor(candidate.getTime() / 1000)
  }

  if (cycle.unit === "month") {
    const targetDay = Math.min(31, Math.max(1, cycle.anchorDay ?? 1))
    const makeDate = (year: number, month: number) => {
      const lastDay = new Date(year, month + 1, 0).getDate()
      return new Date(
        year,
        month,
        Math.min(targetDay, lastDay),
        anchorH,
        anchorM,
        0,
        0
      )
    }
    let candidate = makeDate(now.getFullYear(), now.getMonth())
    if (candidate.getTime() <= now.getTime()) {
      candidate = makeDate(now.getFullYear(), now.getMonth() + interval)
    }
    return Math.floor(candidate.getTime() / 1000)
  }

  return null
}

/** 格式化剩余秒数为简短倒计时（如 2d 4h / 5h 12m / 30m）。 */
export function formatCountdownSeconds(secs: number): string {
  const clamped = Math.max(0, Math.floor(secs))
  const days = Math.floor(clamped / 86400)
  const hours = Math.floor((clamped % 86400) / 3600)
  const mins = Math.max(1, Math.floor((clamped % 3600) / 60))
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  }
  return `${mins}m`
}

/** 预警严重度排序权重（越大越紧急）。 */
export function alertSeverityWeight(severity?: AlertSeverity | null): number {
  if (severity === "critical") return 3
  if (severity === "warning") return 2
  if (severity === "info") return 1
  return 0
}
