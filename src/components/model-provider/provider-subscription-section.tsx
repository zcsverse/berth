"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  CalendarClock,
  Check,
  Globe,
  Loader2,
  Minus,
  Plus,
  RotateCw,
  ScanText,
  Trash2,
} from "lucide-react"
import { useTranslations } from "next-intl"

import {
  browserAction,
  type BrowserSnapshot,
} from "@/components/browser/browser-actions"
import { useBuiltinBrowserAvailable } from "@/lib/desktop/platform"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import {
  consumeProviderResetCard,
  daysUntilYmd,
  extractBillingInfoFromPageText,
  formatCountdownSeconds,
  nextManualResetTimestamp,
  renewProviderSubscription,
  saveProviderSubscription,
  type BillingMode,
  type CycleUnit,
  type ExtractedBillingInfo,
  type ManualResetCycle,
  type ProviderSubscriptionPayload,
  type ResetCard,
} from "@/lib/model-provider"
import { isLocalDesktop, openUrl } from "@/lib/platform"
import { type UsageState } from "@/lib/transport/usage"
import { toast } from "@/lib/notify"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"

interface ProviderSubscriptionSectionProps {
  /** 已落库条目的目标键（`provider:<id>` 或 `login:<agent>`）；新建中传 null。 */
  targetKey: string | null
  value: ProviderSubscriptionPayload
  /** 是否有自动用量/余额 API（有时无需强迫填手动重置周期）。 */
  hasAutoUsage?: boolean
  /** 控制台/官网地址（用于内置浏览器直达与页面提取）。 */
  websiteUrl?: string | null
  /** 来自后端统一缓存的实时用量/余额状态（纯只读展示）。 */
  usageState?: UsageState | null
  /** 默认展开编辑（如新建纯台账订阅时）。 */
  defaultPlanOpen?: boolean
  /** 来自 Hub 而本机不能改。 */
  readOnly?: boolean
  onUpdated?: (next: ProviderSubscriptionPayload) => void
  onDraftChange?: (next: ProviderSubscriptionPayload) => void
}

function defaultExpiryYmd(): string {
  const d = new Date()
  d.setMonth(d.getMonth() + 1)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

export function ProviderSubscriptionSection({
  targetKey,
  value,
  hasAutoUsage = false,
  websiteUrl = null,
  usageState = null,
  defaultPlanOpen = false,
  readOnly = false,
  onUpdated,
  onDraftChange,
}: ProviderSubscriptionSectionProps) {
  const t = useTranslations("ModelProviderSettings.sub")

  const [draft, setDraft] = useState<ProviderSubscriptionPayload>(value)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [tick, setTick] = useState(() => Date.now())
  const [extracting, setExtracting] = useState(false)
  const [extracted, setExtracted] = useState<ExtractedBillingInfo | null>(null)
  const [extractMessage, setExtractMessage] = useState<string | null>(null)

  useEffect(() => {
    setDraft(value)
    setDirty(false)
  }, [value])

  // 默认展开新建纯台账的订阅计划
  useEffect(() => {
    if (defaultPlanOpen && !draft.subscription) {
      const next: ProviderSubscriptionPayload = {
        ...draft,
        subscription: {
          billingMode: "subscription",
          price: null,
          currency: "USD",
          cycle: { unit: "month", interval: 1 },
          expiresAt: defaultExpiryYmd(),
          autoRenew: false,
          remindDaysBefore: 3,
        },
      }
      setDraft(next)
      onDraftChange?.(next)
    }
    // 仅在 defaultPlanOpen 初始切换时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultPlanOpen])

  // 每分钟刷新手动重置倒计时
  useEffect(() => {
    if (!draft.quotaReset?.manualCycle) return
    const timer = window.setInterval(() => setTick(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [draft.quotaReset?.manualCycle])

  const updateDraft = useCallback(
    (
      updater: (
        prev: ProviderSubscriptionPayload
      ) => ProviderSubscriptionPayload
    ) => {
      setDraft((prev) => {
        const next = updater(prev)
        setDirty(true)
        onDraftChange?.(next)
        return next
      })
    },
    [onDraftChange]
  )

  const handleSave = useCallback(async () => {
    if (!targetKey) return
    setSaving(true)
    try {
      const saved = await saveProviderSubscription(targetKey, draft)
      setDraft(saved)
      setDirty(false)
      onUpdated?.(saved)
    } catch (err: unknown) {
      toast.error(toErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }, [draft, onUpdated, targetKey])

  const handleRenew = useCallback(async () => {
    if (!targetKey) return
    setSaving(true)
    try {
      // 若有未保存修改，先保存再顺延
      if (dirty) {
        await saveProviderSubscription(targetKey, draft)
      }
      const next = await renewProviderSubscription(targetKey)
      setDraft(next)
      setDirty(false)
      onUpdated?.(next)
    } catch (err: unknown) {
      toast.error(toErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }, [dirty, draft, onUpdated, targetKey])

  const handleConsumeCard = useCallback(
    async (card: ResetCard) => {
      if (card.remaining <= 0) return
      if (!targetKey) {
        updateDraft((prev) => ({
          ...prev,
          resetCards: prev.resetCards.map((c) =>
            c.id === card.id
              ? { ...c, remaining: Math.max(0, c.remaining - 1) }
              : c
          ),
        }))
        return
      }
      try {
        if (dirty) {
          await saveProviderSubscription(targetKey, draft)
        }
        const next = await consumeProviderResetCard(targetKey, card.id, -1)
        setDraft(next)
        setDirty(false)
        onUpdated?.(next)
        toast(t("cardUsedUndo"), {
          action: {
            label: t("undo"),
            onClick: () => {
              void consumeProviderResetCard(targetKey, card.id, 1)
                .then((reverted) => {
                  setDraft(reverted)
                  onUpdated?.(reverted)
                })
                .catch((err: unknown) => toast.error(toErrorMessage(err)))
            },
          },
        })
      } catch (err: unknown) {
        toast.error(toErrorMessage(err))
      }
    },
    [dirty, draft, onUpdated, t, targetKey, updateDraft]
  )

  const handleAddPlan = useCallback(() => {
    updateDraft((prev) => ({
      ...prev,
      subscription: {
        billingMode: "subscription",
        price: null,
        currency: "USD",
        cycle: { unit: "month", interval: 1 },
        expiresAt: defaultExpiryYmd(),
        autoRenew: false,
        remindDaysBefore: 3,
      },
    }))
  }, [updateDraft])

  const handleRemovePlan = useCallback(() => {
    updateDraft((prev) => ({
      ...prev,
      subscription: null,
    }))
  }, [updateDraft])

  const handleAddResetCard = useCallback(() => {
    const newCard: ResetCard = {
      id: `rc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: t("cardDefaultLabel"),
      remaining: 1,
      expiresAt: draft.subscription?.expiresAt ?? null,
      remindDaysBefore: 3,
      lastUsedAt: null,
    }
    updateDraft((prev) => ({
      ...prev,
      resetCards: [...prev.resetCards, newCard],
    }))
  }, [draft.subscription?.expiresAt, t, updateDraft])

  const handleExtractFromConsole = useCallback(async () => {
    setExtracting(true)
    setExtracted(null)
    setExtractMessage(null)
    try {
      let pageText = ""
      const trimmedUrl = websiteUrl?.trim() || ""
      let targetHost = ""
      if (trimmedUrl) {
        try {
          targetHost = new URL(
            /^https?:\/\//i.test(trimmedUrl)
              ? trimmedUrl
              : `https://${trimmedUrl}`
          ).host.toLowerCase()
        } catch {
          targetHost = ""
        }
      }

      // 优先从当前已打开的 Berth 内置浏览器 Tab 读取（完全复用眼前已登录页面，零额外请求）
      const tabs = await browserAction<
        Array<{ tabId?: string; id?: string; url?: string }>
      >({ action: "list" }).catch(() => [])
      const matchedTab =
        (targetHost
          ? tabs.find((item) =>
              (item.url || "").toLowerCase().includes(targetHost)
            )
          : null) ??
        (tabs.length > 0 && !trimmedUrl ? tabs[tabs.length - 1] : null)

      const matchedTabId = matchedTab?.tabId ?? matchedTab?.id
      if (matchedTabId) {
        const snap = await browserAction<BrowserSnapshot>({
          action: "snapshot",
          tabId: matchedTabId,
        })
        pageText = snap?.text || ""
      } else if (trimmedUrl) {
        // 未打开对应 Tab 时，经 Berth CEF 持久化登录态只读渲染抓取一次
        const snap = await browserAction<BrowserSnapshot>({
          action: "fetch_rendered",
          url: /^https?:\/\//i.test(trimmedUrl)
            ? trimmedUrl
            : `https://${trimmedUrl}`,
          timeoutMs: 15_000,
        })
        pageText = snap?.text || ""
      } else {
        setExtractMessage(t("syncNeedUrl"))
        return
      }

      const parsed = extractBillingInfoFromPageText(pageText)
      if (parsed.matchedFields.length === 0) {
        setExtractMessage(t("syncNone"))
      } else {
        setExtracted(parsed)
      }
    } catch (err: unknown) {
      setExtractMessage(toErrorMessage(err))
    } finally {
      setExtracting(false)
    }
  }, [t, websiteUrl])

  const handleApplyExtracted = useCallback(() => {
    if (!extracted) return
    updateDraft((prev) => {
      const nextSub =
        extracted.expiresAt || extracted.price !== undefined
          ? {
              billingMode: prev.subscription?.billingMode ?? "subscription",
              price: extracted.price ?? prev.subscription?.price ?? null,
              currency:
                extracted.currency ?? prev.subscription?.currency ?? "USD",
              cycle: extracted.cycle ??
                prev.subscription?.cycle ?? {
                  unit: "month" as const,
                  interval: 1,
                },
              expiresAt:
                extracted.expiresAt ?? prev.subscription?.expiresAt ?? null,
              autoRenew: prev.subscription?.autoRenew ?? false,
              remindDaysBefore: prev.subscription?.remindDaysBefore ?? 3,
            }
          : prev.subscription

      let nextCards = prev.resetCards
      if (extracted.resetCardCount !== undefined) {
        if (nextCards.length > 0) {
          nextCards = nextCards.map((c, idx) =>
            idx === 0 ? { ...c, remaining: extracted.resetCardCount! } : c
          )
        } else {
          nextCards = [
            {
              id: `rc_${Date.now()}`,
              label: t("cardDefaultLabel"),
              remaining: extracted.resetCardCount,
              expiresAt: extracted.expiresAt ?? nextSub?.expiresAt ?? null,
              remindDaysBefore: 3,
              lastUsedAt: null,
            },
          ]
        }
      }

      return {
        ...prev,
        subscription: nextSub,
        resetCards: nextCards,
      }
    })
    setExtracted(null)
  }, [extracted, t, updateDraft])

  const liveWindows = useMemo(() => {
    if (!usageState || usageState.status !== "ready") return []
    return usageState.windows
  }, [usageState])
  const effectiveHasAutoUsage = hasAutoUsage || liveWindows.length > 0

  const sub = draft.subscription ?? null
  const quota = draft.quotaReset ?? {
    manualCycle: null,
    wasteAlertEnabled: true,
    lowBalanceThreshold: null,
  }
  const builtinBrowserAvailable = useBuiltinBrowserAvailable()
  const daysLeft = useMemo(() => daysUntilYmd(sub?.expiresAt), [sub?.expiresAt])
  const manualResetCountdown = useMemo(() => {
    const ts = nextManualResetTimestamp(quota.manualCycle, new Date(tick))
    if (!ts) return null
    const secs = ts - Math.floor(tick / 1000)
    return secs > 0 ? formatCountdownSeconds(secs) : null
  }, [quota.manualCycle, tick])

  return (
    <div className="space-y-3 border-t pt-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <CalendarClock className="h-3.5 w-3.5 text-muted-foreground" />
          <span>{t("sectionTitle")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {isLocalDesktop() && websiteUrl?.trim() && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={() => void openUrl(websiteUrl.trim())}
            >
              <Globe className="mr-1 h-3 w-3" />
              {t("openConsole")}
            </Button>
          )}
          {!readOnly && isLocalDesktop() && builtinBrowserAvailable && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              disabled={extracting}
              onClick={() => void handleExtractFromConsole()}
            >
              {extracting ? (
                <Loader2 className="mr-1 h-3 w-3 animate-spin" />
              ) : (
                <ScanText className="mr-1 h-3 w-3" />
              )}
              {extracting ? t("syncingPage") : t("syncFromPage")}
            </Button>
          )}
          {!readOnly && !sub && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={handleAddPlan}
            >
              <Plus className="mr-1 h-3 w-3" />
              {t("addPlan")}
            </Button>
          )}
          {!readOnly && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={handleAddResetCard}
            >
              <Plus className="mr-1 h-3 w-3" />
              {t("addResetCard")}
            </Button>
          )}
          {targetKey && dirty && (
            <Button
              type="button"
              size="sm"
              className="h-6 px-2.5 text-[11px]"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {t("saveSub")}
            </Button>
          )}
        </div>
      </div>

      <fieldset disabled={readOnly} className="min-w-0 space-y-3">
        {/* 从内置浏览器提取的结果预览确认条 */}
        {extracted && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2 text-foreground">
              {extracted.expiresAt && (
                <span>
                  {t("expiresAt")}: <strong>{extracted.expiresAt}</strong>
                </span>
              )}
              {extracted.price !== undefined && (
                <span>
                  {extracted.currency || "USD"} {extracted.price}
                </span>
              )}
              {extracted.resetCardCount !== undefined && (
                <span>
                  {t("resetCards")}: <strong>{extracted.resetCardCount}</strong>
                </span>
              )}
              {extracted.remainingBalance !== undefined && (
                <span>
                  {extracted.balanceCurrency || ""} {extracted.remainingBalance}
                </span>
              )}
              {extracted.remainingPercent !== undefined && (
                <span>{extracted.remainingPercent}%</span>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={handleApplyExtracted}
            >
              <Check className="mr-1 h-3 w-3" />
              {t("syncApply")}
            </Button>
          </div>
        )}
        {extractMessage && (
          <div className="text-[11px] text-muted-foreground">
            {extractMessage}
          </div>
        )}

        {/* 来自后端缓存的真实实时配额窗口（有数据时展示，无数据不占位） */}
        {liveWindows.length > 0 && (
          <div className="space-y-1.5 rounded-md border bg-muted/15 p-2.5">
            <div className="text-[11px] font-medium text-muted-foreground">
              {t("liveUsage")}
            </div>
            <div className="space-y-1.5">
              {liveWindows.map((win) => {
                const remPct =
                  win.usedPercent != null
                    ? Math.max(0, Math.min(100, 100 - win.usedPercent))
                    : null
                const resetSecs =
                  win.resetsAt != null
                    ? (win.resetsAt > 1_000_000_000_000
                        ? Math.floor(win.resetsAt / 1000)
                        : win.resetsAt) - Math.floor(tick / 1000)
                    : null
                return (
                  <div key={win.id} className="space-y-1 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{win.label}</span>
                      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                        {remPct !== null && <span>{remPct}%</span>}
                        {win.remaining != null && (
                          <span>
                            {win.remaining.toFixed(2)}
                            {win.unit ? ` ${win.unit}` : ""}
                          </span>
                        )}
                        {resetSecs != null && resetSecs > 0 && (
                          <span>{formatCountdownSeconds(resetSecs)}</span>
                        )}
                      </div>
                    </div>
                    {remPct !== null && (
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={cn(
                            "h-full rounded-full transition-all",
                            remPct <= 15
                              ? "bg-destructive"
                              : remPct <= 35
                                ? "bg-amber-500"
                                : "bg-primary"
                          )}
                          style={{ width: `${remPct}%` }}
                        />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* 订阅账单与到期日 */}
        {sub && (
          <div className="space-y-2.5 rounded-md border bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <select
                  value={sub.billingMode}
                  onChange={(e) => {
                    const billingMode = e.target.value as BillingMode
                    updateDraft((prev) => ({
                      ...prev,
                      subscription: prev.subscription
                        ? { ...prev.subscription, billingMode }
                        : null,
                    }))
                  }}
                  aria-label={t("billingMode")}
                  className="h-7 rounded-md border bg-background px-2 text-xs"
                >
                  <option value="subscription">{t("modeSubscription")}</option>
                  <option value="quota_pack">{t("modeQuotaPack")}</option>
                  <option value="pay_as_you_go">{t("modePayAsYouGo")}</option>
                </select>

                {daysLeft !== null && (
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5 text-[11px] font-medium",
                      daysLeft < 0
                        ? "bg-destructive/15 text-destructive"
                        : daysLeft <= sub.remindDaysBefore
                          ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                          : "bg-muted text-muted-foreground"
                    )}
                  >
                    {daysLeft < 0
                      ? t("daysOverdue", { days: Math.abs(daysLeft) })
                      : daysLeft === 0
                        ? t("dueToday")
                        : t("daysLeft", { days: daysLeft })}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {targetKey && sub.expiresAt && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px]"
                    disabled={saving}
                    onClick={() => void handleRenew()}
                  >
                    <RotateCw className="mr-1 h-3 w-3" />
                    {t("renewOnce")}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 w-6 px-0 text-muted-foreground hover:text-destructive"
                  title={t("removePlan")}
                  aria-label={t("removePlan")}
                  onClick={handleRemovePlan}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <label className="space-y-1">
                <span className="text-[11px] text-muted-foreground">
                  {t("price")}
                </span>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  className="h-7 text-xs"
                  value={sub.price ?? ""}
                  onChange={(e) => {
                    const val =
                      e.target.value === "" ? null : Number(e.target.value)
                    updateDraft((prev) => ({
                      ...prev,
                      subscription: prev.subscription
                        ? { ...prev.subscription, price: val }
                        : null,
                    }))
                  }}
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] text-muted-foreground">
                  {t("currency")}
                </span>
                <select
                  value={(sub.currency || "USD").toUpperCase()}
                  onChange={(e) => {
                    const currency = e.target.value
                    updateDraft((prev) => ({
                      ...prev,
                      subscription: prev.subscription
                        ? { ...prev.subscription, currency }
                        : null,
                    }))
                  }}
                  className="h-7 w-full rounded-md border bg-background px-2 text-xs"
                >
                  <option value="USD">USD ($)</option>
                  <option value="CNY">CNY (¥)</option>
                  <option value="EUR">EUR (€)</option>
                  <option value="JPY">JPY (¥)</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] text-muted-foreground">
                  {t("cycle")}
                </span>
                <div className="flex gap-1">
                  <Input
                    type="number"
                    min="1"
                    className="h-7 w-14 text-xs"
                    value={sub.cycle?.interval ?? 1}
                    onChange={(e) => {
                      const interval = Math.max(1, Number(e.target.value) || 1)
                      updateDraft((prev) => ({
                        ...prev,
                        subscription: prev.subscription
                          ? {
                              ...prev.subscription,
                              cycle: {
                                unit: prev.subscription.cycle?.unit ?? "month",
                                interval,
                              },
                            }
                          : null,
                      }))
                    }}
                  />
                  <select
                    value={sub.cycle?.unit ?? "month"}
                    onChange={(e) => {
                      const unit = e.target.value as CycleUnit
                      updateDraft((prev) => ({
                        ...prev,
                        subscription: prev.subscription
                          ? {
                              ...prev.subscription,
                              cycle: {
                                unit,
                                interval:
                                  prev.subscription.cycle?.interval ?? 1,
                              },
                            }
                          : null,
                      }))
                    }}
                    className="h-7 flex-1 rounded-md border bg-background px-1.5 text-xs"
                  >
                    <option value="day">{t("unitDay")}</option>
                    <option value="week">{t("unitWeek")}</option>
                    <option value="month">{t("unitMonth")}</option>
                    <option value="year">{t("unitYear")}</option>
                  </select>
                </div>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] text-muted-foreground">
                  {t("expiresAt")}
                </span>
                <Input
                  type="date"
                  className="h-7 text-xs"
                  value={sub.expiresAt ?? ""}
                  onChange={(e) => {
                    const expiresAt = e.target.value || null
                    updateDraft((prev) => ({
                      ...prev,
                      subscription: prev.subscription
                        ? { ...prev.subscription, expiresAt }
                        : null,
                    }))
                  }}
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-0.5">
              <label className="flex items-center gap-2 text-xs">
                <Switch
                  checked={sub.autoRenew}
                  onCheckedChange={(autoRenew) => {
                    updateDraft((prev) => ({
                      ...prev,
                      subscription: prev.subscription
                        ? { ...prev.subscription, autoRenew }
                        : null,
                    }))
                  }}
                />
                <span>{t("autoRenew")}</span>
              </label>

              <label className="flex items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">{t("remindDays")}</span>
                <Input
                  type="number"
                  min="0"
                  max="30"
                  className="h-6 w-14 text-xs"
                  value={sub.remindDaysBefore}
                  onChange={(e) => {
                    const remindDaysBefore = Math.min(
                      30,
                      Math.max(0, Number(e.target.value) || 0)
                    )
                    updateDraft((prev) => ({
                      ...prev,
                      subscription: prev.subscription
                        ? { ...prev.subscription, remindDaysBefore }
                        : null,
                    }))
                  }}
                />
              </label>
            </div>
          </div>
        )}

        {/* 配额重置与预警（有订阅或有自动用量时展示） */}
        {(sub || effectiveHasAutoUsage || draft.quotaReset) && (
          <div className="space-y-2 rounded-md border bg-muted/10 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs">
                <Switch
                  checked={quota.wasteAlertEnabled}
                  onCheckedChange={(wasteAlertEnabled) => {
                    updateDraft((prev) => ({
                      ...prev,
                      quotaReset: {
                        manualCycle: prev.quotaReset?.manualCycle ?? null,
                        lowBalanceThreshold:
                          prev.quotaReset?.lowBalanceThreshold ?? null,
                        wasteAlertEnabled,
                      },
                    }))
                  }}
                />
                <span>{t("wasteAlert")}</span>
              </label>

              {sub?.billingMode === "pay_as_you_go" && (
                <label className="flex items-center gap-1.5 text-xs">
                  <span className="text-muted-foreground">
                    {t("lowBalanceThreshold")}
                  </span>
                  <Input
                    type="number"
                    step="0.5"
                    min="0"
                    className="h-6 w-20 text-xs"
                    value={quota.lowBalanceThreshold ?? ""}
                    onChange={(e) => {
                      const lowBalanceThreshold =
                        e.target.value === "" ? null : Number(e.target.value)
                      updateDraft((prev) => ({
                        ...prev,
                        quotaReset: {
                          manualCycle: prev.quotaReset?.manualCycle ?? null,
                          wasteAlertEnabled:
                            prev.quotaReset?.wasteAlertEnabled ?? true,
                          lowBalanceThreshold,
                        },
                      }))
                    }}
                  />
                </label>
              )}
            </div>

            {!effectiveHasAutoUsage && (
              <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                <span className="text-muted-foreground">
                  {t("manualReset")}
                </span>
                <select
                  value={quota.manualCycle?.unit ?? "none"}
                  onChange={(e) => {
                    const val = e.target.value
                    const manualCycle: ManualResetCycle | null =
                      val === "none"
                        ? null
                        : {
                            unit: val as ManualResetCycle["unit"],
                            interval: quota.manualCycle?.interval ?? 1,
                            anchorTime:
                              quota.manualCycle?.anchorTime ?? "00:00",
                            anchorDay: quota.manualCycle?.anchorDay ?? 1,
                          }
                    updateDraft((prev) => ({
                      ...prev,
                      quotaReset: {
                        wasteAlertEnabled:
                          prev.quotaReset?.wasteAlertEnabled ?? true,
                        lowBalanceThreshold:
                          prev.quotaReset?.lowBalanceThreshold ?? null,
                        manualCycle,
                      },
                    }))
                  }}
                  className="h-7 rounded-md border bg-background px-2 text-xs"
                >
                  <option value="none">{t("manualResetNone")}</option>
                  <option value="hour">{t("unitHour")}</option>
                  <option value="day">{t("unitDay")}</option>
                  <option value="week">{t("unitWeek")}</option>
                  <option value="month">{t("unitMonth")}</option>
                </select>

                {quota.manualCycle && (
                  <>
                    <Input
                      type="number"
                      min="1"
                      className="h-7 w-14 text-xs"
                      value={quota.manualCycle.interval}
                      onChange={(e) => {
                        const interval = Math.max(
                          1,
                          Number(e.target.value) || 1
                        )
                        updateDraft((prev) => ({
                          ...prev,
                          quotaReset: {
                            wasteAlertEnabled:
                              prev.quotaReset?.wasteAlertEnabled ?? true,
                            lowBalanceThreshold:
                              prev.quotaReset?.lowBalanceThreshold ?? null,
                            manualCycle: prev.quotaReset?.manualCycle
                              ? { ...prev.quotaReset.manualCycle, interval }
                              : null,
                          },
                        }))
                      }}
                    />
                    {quota.manualCycle.unit !== "hour" && (
                      <Input
                        type="time"
                        className="h-7 w-24 text-xs"
                        value={quota.manualCycle.anchorTime ?? "00:00"}
                        onChange={(e) => {
                          const anchorTime = e.target.value || "00:00"
                          updateDraft((prev) => ({
                            ...prev,
                            quotaReset: {
                              wasteAlertEnabled:
                                prev.quotaReset?.wasteAlertEnabled ?? true,
                              lowBalanceThreshold:
                                prev.quotaReset?.lowBalanceThreshold ?? null,
                              manualCycle: prev.quotaReset?.manualCycle
                                ? { ...prev.quotaReset.manualCycle, anchorTime }
                                : null,
                            },
                          }))
                        }}
                      />
                    )}
                    {(quota.manualCycle.unit === "week" ||
                      quota.manualCycle.unit === "month") && (
                      <Input
                        type="number"
                        min="1"
                        max={quota.manualCycle.unit === "week" ? 7 : 31}
                        className="h-7 w-14 text-xs"
                        aria-label={t("anchorDay")}
                        value={quota.manualCycle.anchorDay ?? 1}
                        onChange={(e) => {
                          const anchorDay = Math.max(
                            1,
                            Number(e.target.value) || 1
                          )
                          updateDraft((prev) => ({
                            ...prev,
                            quotaReset: {
                              wasteAlertEnabled:
                                prev.quotaReset?.wasteAlertEnabled ?? true,
                              lowBalanceThreshold:
                                prev.quotaReset?.lowBalanceThreshold ?? null,
                              manualCycle: prev.quotaReset?.manualCycle
                                ? { ...prev.quotaReset.manualCycle, anchorDay }
                                : null,
                            },
                          }))
                        }}
                      />
                    )}
                    {manualResetCountdown && (
                      <span className="ml-auto text-[11px] text-muted-foreground">
                        {t("nextReset")}: {manualResetCountdown}
                      </span>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {/* 重置卡列表（文件列表行风格，库存 0 弱化） */}
        {draft.resetCards.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-muted-foreground">
              {t("resetCards")}
            </div>
            <div className="divide-y rounded-md border">
              {draft.resetCards.map((card) => {
                const cardDays = daysUntilYmd(card.expiresAt)
                const depleted = card.remaining === 0
                return (
                  <div
                    key={card.id}
                    className={cn(
                      "flex flex-wrap items-center gap-2 px-2.5 py-1.5 text-xs",
                      depleted && "opacity-55"
                    )}
                  >
                    <Input
                      className="h-6 min-w-[90px] flex-1 text-xs"
                      value={card.label}
                      aria-label={t("cardLabel")}
                      onChange={(e) => {
                        const label = e.target.value
                        updateDraft((prev) => ({
                          ...prev,
                          resetCards: prev.resetCards.map((c) =>
                            c.id === card.id ? { ...c, label } : c
                          ),
                        }))
                      }}
                    />
                    <label className="flex items-center gap-1">
                      <span className="text-[11px] text-muted-foreground">
                        {t("cardRemaining")}
                      </span>
                      <Input
                        type="number"
                        min="0"
                        className="h-6 w-14 text-xs"
                        value={card.remaining}
                        onChange={(e) => {
                          const remaining = Math.max(
                            0,
                            Number(e.target.value) || 0
                          )
                          updateDraft((prev) => ({
                            ...prev,
                            resetCards: prev.resetCards.map((c) =>
                              c.id === card.id ? { ...c, remaining } : c
                            ),
                          }))
                        }}
                      />
                    </label>
                    <Input
                      type="date"
                      className="h-6 w-32 text-xs"
                      aria-label={t("cardExpiresAt")}
                      value={card.expiresAt ?? ""}
                      onChange={(e) => {
                        const expiresAt = e.target.value || null
                        updateDraft((prev) => ({
                          ...prev,
                          resetCards: prev.resetCards.map((c) =>
                            c.id === card.id ? { ...c, expiresAt } : c
                          ),
                        }))
                      }}
                    />
                    {!depleted &&
                      cardDays !== null &&
                      cardDays <= card.remindDaysBefore && (
                        <span
                          className={cn(
                            "rounded px-1 py-0.5 text-[10px] font-medium",
                            cardDays < 0
                              ? "bg-destructive/15 text-destructive"
                              : "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                          )}
                        >
                          {cardDays < 0
                            ? t("badgeCardExpired")
                            : t("badgeCardExpiring", { days: cardDays })}
                        </span>
                      )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[11px]"
                      disabled={depleted}
                      onClick={() => void handleConsumeCard(card)}
                    >
                      <Minus className="mr-0.5 h-3 w-3" />1
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 w-6 px-0 text-muted-foreground hover:text-destructive"
                      onClick={() => {
                        updateDraft((prev) => ({
                          ...prev,
                          resetCards: prev.resetCards.filter(
                            (c) => c.id !== card.id
                          ),
                        }))
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </fieldset>
    </div>
  )
}
