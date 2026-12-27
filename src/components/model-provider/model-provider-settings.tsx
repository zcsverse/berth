"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Bell,
  CalendarClock,
  CloudDownload,
  Download,
  ExternalLink,
  FileInput,
  FileOutput,
  Loader2,
  MoreHorizontal,
  Plus,
  Server,
  Trash2,
  Wallet,
} from "lucide-react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import { toErrorMessage } from "@/lib/app-error"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Switch } from "@/components/ui/switch"
import {
  API_LABELS,
  ApiToggles,
  ModelMappingEditor,
} from "@/components/model-provider/model-mapping-editor"
import { useAgentProfiles } from "@/hooks/use-agent-profiles"
import { DecisionPanel } from "@/components/model-provider/decision-panel"
import {
  EndpointList,
  KNOWN_ENDPOINTS,
  endpointError,
  endpointKey,
  type EndpointRow,
  type KnownEndpoint,
} from "@/components/model-provider/endpoint-list"
import { LoginCardDetail } from "@/components/model-provider/login-card-detail"
import { ProviderSubscriptionSection } from "@/components/model-provider/provider-subscription-section"
import { ProviderTokenUsage } from "@/components/model-provider/provider-token-usage"
import { subscribeModelProvidersChanged } from "@/lib/transport"
import {
  createModelProvider,
  deleteModelProvider,
  listModelProviders,
  updateModelProvider,
} from "@/lib/api"
import {
  fetchProviderModels,
  mergeFetchedModels,
  providerDefaultApis,
  modelRecord,
  parseModelEntry,
  providerCatalogModels,
  importCcSwitchProviders,
  transferProviders,
  getProxyAccess,
  type ProxyAccess,
  listLoginCards,
  type LoginEntry,
  resolveProviderProtocolUrls,
  serializeModels,
  listProviderSubscriptions,
  saveProviderSubscription,
  evaluateProviderAlerts,
  setProviderAlertPrefs,
  emptySubscriptionPayload,
  monthlyEquivalentByCurrency,
  daysUntilYmd,
  formatCountdownSeconds,
  alertSeverityWeight,
  type ModelApi,
  type ProviderModel,
  type ProviderAlert,
  type ProviderAlertPrefs,
  type ProviderSubscriptionPayload,
} from "@/lib/model-provider"
import {
  fetchProviderBalance,
  readAccountUsage,
  readProviderTokenTotals,
  subscribeProviderSubscriptionChanged,
  subscribeProviderUsageUpdated,
  type UsageState,
} from "@/lib/transport/usage"
import {
  isLocalDesktop,
  openFileDialog,
  openUrl,
  saveFileDialog,
} from "@/lib/platform"
import { type ModelProviderInfo } from "@/lib/types"
import { useCanConfigureHub } from "@/hooks/use-can-configure-hub"
import { useSharedAccountUsage } from "@/hooks/use-shared-account-usage"
import { cn } from "@/lib/utils"
import { SettingsSplit } from "@/components/settings/settings-split"
import {
  usageWindowParts,
  type UsageTranslator,
} from "@/lib/agent/usage-window"
import {
  extractAppCommandError,
  toLocalizedErrorMessage,
  type AppErrorTranslator,
} from "@/lib/app-error"

/** 该地址不提供模型列表（换下一个协议地址再试）；其余错误应当停下。 */
const LISTING_UNSUPPORTED = new Set([
  "fetchError.notFound",
  "fetchError.notSupported",
  "fetchError.notJson",
  "fetchError.unexpectedShape",
])

function isListingUnsupported(error: unknown): boolean {
  const key = extractAppCommandError(error)?.i18n_key
  return key ? LISTING_UNSUPPORTED.has(key) : false
}

function formatProviderFetchError(
  error: unknown,
  translate: AppErrorTranslator
): string {
  const localized = toLocalizedErrorMessage(error, translate)
  const providerMessage =
    extractAppCommandError(error)?.i18n_params?.providerMessage?.trim()
  if (providerMessage && !localized.includes(providerMessage)) {
    return `${localized} ${translate("fetchError.providerSaid", {
      message: providerMessage,
    })}`
  }
  return localized
}

/**
 * 模型服务商管理（设置页全局名单）：左右布局——左侧全部档案，
 * 右侧详情。一份模型列表，启动栏与各 Agent 共用。
 */
export function ModelProviderSettings() {
  const t = useTranslations("ModelProviderSettings")
  const format = useFormatter()
  const [providers, setProviders] = useState<ModelProviderInfo[]>([])
  const [loading, setLoading] = useState(true)
  /** 选中的档案 id;"new" = 新建服务商;"new-ledger" = 新建纯订阅台账;null = 空态。 */
  const [selected, setSelected] = useState<
    number | "new" | "new-ledger" | null
  >(null)
  const [importing, setImporting] = useState(false)
  const [subscriptions, setSubscriptions] = useState<
    Record<string, ProviderSubscriptionPayload>
  >({})
  const [ownUsage, setOwnUsage] = useState<Record<string, UsageState>>({})
  const sharedUsage = useSharedAccountUsage()
  /** 本机查到的与共用的取较新的。 */
  const usageByKey = useMemo(() => {
    const next = { ...ownUsage }
    for (const state of sharedUsage) {
      if (!state.own) continue
      const key = state.subject.startsWith("provider:")
        ? state.subject
        : `login:${state.subject}`
      if ((next[key]?.updatedAt ?? 0) < (state.updatedAt ?? 0))
        next[key] = state
    }
    return next
  }, [ownUsage, sharedUsage])
  /** 各账号 / API 近 7 天 Token 总量。 */
  const [tokenTotals, setTokenTotals] = useState<Record<string, number>>({})
  useEffect(() => {
    void readProviderTokenTotals(7)
      .then(setTokenTotals)
      .catch(() => {})
  }, [])
  const [alerts, setAlerts] = useState<ProviderAlert[]>([])
  const [alertPrefs, setAlertPrefs] = useState<ProviderAlertPrefs>({
    osNotificationsEnabled: true,
    dndEnabled: false,
    dndStart: "23:00",
    dndEnd: "08:00",
  })
  const [filterKind, setFilterKind] = useState<
    "all" | "callable" | "ledger" | "alerts"
  >("all")
  const [sortBy, setSortBy] = useState<"default" | "alerts" | "expiry">(
    "default"
  )
  const [showAlertPrefs, setShowAlertPrefs] = useState(false)
  // 登录凭证卡由 tool.json `logins` 声明生成（不落库），同 loginId 并为一张卡。
  const [loginEntries, setLoginEntries] = useState<LoginEntry[]>([])
  const [loginCheckedAt, setLoginCheckedAt] = useState<Date | null>(null)
  const [loginId, setLoginId] = useState<string | null>(null)
  const loadLogins = useCallback(async () => {
    try {
      setLoginEntries(await listLoginCards())
      setLoginCheckedAt(new Date())
    } catch {
      setLoginEntries([])
    }
  }, [])
  useEffect(() => {
    void loadLogins()
  }, [loadLogins])
  const loadSubscriptionsAndAlerts = useCallback(async () => {
    try {
      const [subs, snap] = await Promise.all([
        listProviderSubscriptions().catch(
          () => ({}) as Record<string, ProviderSubscriptionPayload>
        ),
        evaluateProviderAlerts(false).catch(() => null),
      ])
      // 内容没变的沿用原来的对象，不然每次用量更新都会冲掉没保存的修改。
      setSubscriptions((prev) =>
        Object.fromEntries(
          Object.entries(subs ?? {}).map(([key, value]) => [
            key,
            JSON.stringify(prev[key]) === JSON.stringify(value)
              ? prev[key]
              : value,
          ])
        )
      )
      if (snap) {
        setAlerts(snap.alerts ?? [])
        if (snap.prefs) setAlertPrefs(snap.prefs)
      }
    } catch {
      // 忽略异常，不影响主列表
    }
  }, [])
  useEffect(() => {
    void loadSubscriptionsAndAlerts()
    let alive = true
    let unsub: (() => void) | null = null
    void subscribeProviderSubscriptionChanged(
      () => void loadSubscriptionsAndAlerts()
    )
      .then((off) => {
        if (alive) unsub = off
        else off()
      })
      .catch(() => {})
    return () => {
      alive = false
      unsub?.()
    }
  }, [loadSubscriptionsAndAlerts])
  useEffect(() => {
    let alive = true
    const applyStates = (states: UsageState[]) => {
      if (!alive || !Array.isArray(states)) return
      const next: Record<string, UsageState> = {}
      for (const state of states) {
        if (state.subject.startsWith("provider:")) {
          next[state.subject] = state
        } else {
          next[`login:${state.subject}`] = state
        }
      }
      setOwnUsage(next)
    }
    void readAccountUsage()
      .then(applyStates)
      .catch(() => {})
    let unsub: (() => void) | null = null
    void subscribeProviderUsageUpdated((state) => {
      if (!alive || !state) return
      const key = state.subject.startsWith("provider:")
        ? state.subject
        : `login:${state.subject}`
      setOwnUsage((prev) => ({ ...prev, [key]: state }))
      void loadSubscriptionsAndAlerts()
    })
      .then((fn) => {
        if (alive) {
          unsub = fn
        } else {
          fn()
        }
      })
      .catch(() => {})
    return () => {
      alive = false
      unsub?.()
    }
  }, [loadSubscriptionsAndAlerts])
  const loginCards = useMemo(() => {
    const cards = new Map<string, LoginEntry[]>()
    for (const entry of loginEntries) {
      cards.set(entry.loginId, [...(cards.get(entry.loginId) ?? []), entry])
    }
    return [...cards.values()]
  }, [loginEntries])
  const selectedLogin = loginCards.find((card) => card[0]?.loginId === loginId)
  const selectProvider = (id: number | "new" | "new-ledger" | null) => {
    setLoginId(null)
    setSelected(id)
  }

  const alertsByKey = useMemo(() => {
    const map = new Map<string, ProviderAlert[]>()
    for (const alert of alerts) {
      const list = map.get(alert.targetKey) ?? []
      list.push(alert)
      map.set(alert.targetKey, list)
    }
    return map
  }, [alerts])

  const monthlyTotals = useMemo(
    () => monthlyEquivalentByCurrency(subscriptions),
    [subscriptions]
  )

  const formatAlertBadge = useCallback(
    (targetKey: string) => {
      const top = alertsByKey.get(targetKey)?.[0]
      if (!top) return null
      let label = ""
      if (top.kind === "expired") {
        label = t("sub.badgeExpired")
      } else if (top.kind === "expiring_soon") {
        const d = top.daysRemaining ?? 0
        label =
          d === 0
            ? t("sub.badgeExpiresToday")
            : t("sub.badgeExpiresIn", { days: d })
      } else if (top.kind === "reset_card_expired") {
        label = t("sub.badgeCardExpired")
      } else if (top.kind === "reset_card_expiring") {
        label = t("sub.badgeCardExpiring", { days: top.daysRemaining ?? 0 })
      } else if (top.kind === "low_balance") {
        label = t("sub.badgeLowBalance")
      } else if (top.kind === "waste_risk") {
        label = t("sub.badgeWaste", { percent: top.remainingPercent ?? 0 })
      }
      return { label, severity: top.severity }
    },
    [alertsByKey, t]
  )

  const formatLiveSummary = useCallback(
    (targetKey: string): string | null => {
      const state = usageByKey[targetKey]
      if (!state || state.status !== "ready" || state.windows.length === 0) {
        return null
      }
      const win = state.windows[0]
      if (win.usedPercent != null) {
        const rem = Math.max(0, Math.min(100, 100 - win.usedPercent))
        const nowSecs = Math.floor(Date.now() / 1000)
        const resetSecs =
          win.resetsAt != null
            ? (win.resetsAt > 1_000_000_000_000
                ? Math.floor(win.resetsAt / 1000)
                : win.resetsAt) - nowSecs
            : null
        return resetSecs && resetSecs > 0
          ? `${rem}% · ${formatCountdownSeconds(resetSecs)}`
          : `${rem}%`
      }
      if (win.remaining != null) {
        const unit =
          win.unit === "CNY"
            ? "¥"
            : win.unit === "USD"
              ? "$"
              : `${win.unit ?? ""} `
        return `${unit}${win.remaining.toFixed(1)}`
      }
      return null
    },
    [usageByKey]
  )

  const renderTokenTotal = (key: string) => {
    const total = tokenTotals[key]
    if (!total) return null
    const count = format.number(total, {
      notation: "compact",
      maximumFractionDigits: 1,
    })
    const label = t("tokenUsage.last7d", { count })
    return (
      <span
        className="shrink-0 text-[10px] tabular-nums text-muted-foreground"
        title={label}
        aria-label={label}
      >
        {count}
      </span>
    )
  }

  const visibleProviders = useMemo(() => {
    const filtered = providers.filter((p) => {
      const key = `provider:${p.id}`
      if (filterKind === "callable") return p.kind !== "ledger"
      if (filterKind === "ledger") return p.kind === "ledger"
      if (filterKind === "alerts")
        return (alertsByKey.get(key)?.length ?? 0) > 0
      return true
    })
    if (sortBy === "default") return filtered
    return [...filtered].sort((a, b) => {
      const keyA = `provider:${a.id}`
      const keyB = `provider:${b.id}`
      if (sortBy === "alerts") {
        const wa = alertSeverityWeight(alertsByKey.get(keyA)?.[0]?.severity)
        const wb = alertSeverityWeight(alertsByKey.get(keyB)?.[0]?.severity)
        if (wa !== wb) return wb - wa
      }
      if (sortBy === "expiry" || sortBy === "alerts") {
        const da = daysUntilYmd(subscriptions[keyA]?.subscription?.expiresAt)
        const db = daysUntilYmd(subscriptions[keyB]?.subscription?.expiresAt)
        const na = da ?? 999_999
        const nb = db ?? 999_999
        if (na !== nb) return na - nb
      }
      return a.id - b.id
    })
  }, [alertsByKey, filterKind, providers, sortBy, subscriptions])

  const visibleLoginCards = useMemo(() => {
    if (filterKind === "ledger") return []
    if (filterKind === "alerts") {
      return loginCards.filter((card) => {
        const usageEntry = card.find((item) => item.hasUsage && item.agentType)
        const key = `login:${usageEntry?.agentType || card[0]?.agentType || card[0]?.loginId || ""}`
        return (alertsByKey.get(key)?.length ?? 0) > 0
      })
    }
    return loginCards
  }, [alertsByKey, filterKind, loginCards])

  const handleUpdateAlertPrefs = useCallback(
    async (next: ProviderAlertPrefs) => {
      setAlertPrefs(next)
      try {
        const saved = await setProviderAlertPrefs(next)
        setAlertPrefs(saved)
      } catch (err: unknown) {
        toast.error(toErrorMessage(err))
      }
    },
    []
  )

  const loadProviders = useCallback(async () => {
    try {
      const rows = await listModelProviders()
      setProviders(rows)
    } catch (error) {
      toast.error(t("loadFailed"), { description: toErrorMessage(error) })
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    loadProviders().catch(console.error)
  }, [loadProviders])

  useEffect(() => {
    let alive = true
    let unsub: (() => void) | null = null
    void subscribeModelProvidersChanged(() => {
      if (!alive) return
      void loadProviders()
    })
      .then((fn) => {
        if (alive) {
          unsub = fn
        } else {
          fn()
        }
      })
      .catch(() => {})
    return () => {
      alive = false
      unsub?.()
    }
  }, [loadProviders])

  // 已入网但不是管理设备：不能往共享配置里新建或导入；角色一变就重读，条目的只读标记跟着变。
  const canConfigure = useCanConfigureHub(loadProviders)

  // 选中行被删/被过滤时回落到空态。
  useEffect(() => {
    if (selected === "new" || selected === "new-ledger") return
    if (selected != null && !providers.some((p) => p.id === selected)) {
      setSelected(null)
    }
  }, [providers, selected])

  const selectedProvider = useMemo(
    () =>
      selected === "new" || selected === "new-ledger" || selected == null
        ? null
        : (providers.find((p) => p.id === selected) ?? null),
    [providers, selected]
  )

  const handleImportCcSwitch = useCallback(async () => {
    setImporting(true)
    try {
      const summary = await importCcSwitchProviders()
      toast.success(
        t("importCcSwitchDone", {
          imported: summary.imported,
          duplicates: summary.skippedDuplicate,
          incomplete: summary.skippedIncomplete + summary.unsupported,
        })
      )
      await loadProviders()
    } catch (err: unknown) {
      toast.error(
        err instanceof Error ? err.message : t("importCcSwitchFailed")
      )
    } finally {
      setImporting(false)
    }
  }, [loadProviders, t])

  /** 档案备份：导出不含 Key 的 JSON / 从该文件导入（Key 导入后另填）。 */
  const handleTransfer = useCallback(
    async (operation: "export" | "import") => {
      const path =
        operation === "export"
          ? await saveFileDialog({
              defaultPath: "berth-providers.json",
              filters: [{ name: "JSON", extensions: ["json"] }],
            })
          : await openFileDialog({ title: t("transfer.importTitle") })
      if (typeof path !== "string") return
      setImporting(true)
      try {
        const summary = await transferProviders(operation, path)
        if (operation === "export") {
          toast.success(t("transfer.exported", { count: summary.providers }))
        } else {
          toast.success(
            t("transfer.imported", {
              count: summary.providers,
              duplicates: summary.skippedDuplicate,
            })
          )
          await loadProviders()
        }
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : t("transfer.failed"))
      } finally {
        setImporting(false)
      }
    },
    [loadProviders, t]
  )

  const afterSave = useCallback(
    async (id?: number) => {
      await Promise.all([loadProviders(), loadSubscriptionsAndAlerts()])
      setSelected(id ?? null)
    },
    [loadProviders, loadSubscriptionsAndAlerts]
  )

  return (
    <div className="flex h-full min-h-0">
      <SettingsSplit
        listClassName="w-52"
        className="p-3"
        list={
          <>
            <div className="space-y-1.5 border-b p-2">
              <div className="flex items-center gap-1.5">
                {canConfigure ? (
                  <Button
                    size="sm"
                    className="h-7 flex-1 text-xs"
                    onClick={() => selectProvider("new")}
                  >
                    <Plus className="mr-1 h-3.5 w-3.5" />
                    {t("newProvider")}
                  </Button>
                ) : null}
                {canConfigure || isLocalDesktop() ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 w-7 shrink-0 px-0"
                        title={t("moreActions")}
                        aria-label={t("moreActions")}
                        disabled={importing}
                      >
                        {importing ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {canConfigure ? (
                        <>
                          <DropdownMenuItem
                            onSelect={() => selectProvider("new-ledger")}
                          >
                            <CalendarClock className="h-3.5 w-3.5" />
                            {t("sub.newLedger")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() => void handleImportCcSwitch()}
                          >
                            <Download className="h-3.5 w-3.5" />
                            {t("importCcSwitch")}
                          </DropdownMenuItem>
                        </>
                      ) : null}
                      {canConfigure && isLocalDesktop() ? (
                        <DropdownMenuItem
                          onSelect={() => void handleTransfer("import")}
                        >
                          <FileInput className="h-3.5 w-3.5" />
                          {t("transfer.import")}
                        </DropdownMenuItem>
                      ) : null}
                      {isLocalDesktop() ? (
                        <DropdownMenuItem
                          onSelect={() => void handleTransfer("export")}
                        >
                          <FileOutput className="h-3.5 w-3.5" />
                          {t("transfer.export")}
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
                <Button
                  size="sm"
                  variant={showAlertPrefs ? "secondary" : "outline"}
                  className="relative h-7 w-7 shrink-0 px-0"
                  title={t("sub.alertSettings")}
                  aria-label={t("sub.alertSettings")}
                  onClick={() => setShowAlertPrefs((v) => !v)}
                >
                  <Bell className="h-3.5 w-3.5" />
                  {alerts.length > 0 && (
                    <span className="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-destructive px-0.5 text-[9px] font-semibold text-destructive-foreground">
                      {alerts.length}
                    </span>
                  )}
                </Button>
              </div>

              {showAlertPrefs && (
                <fieldset
                  disabled={!canConfigure}
                  className="space-y-2 rounded-md border bg-muted/20 p-2 text-[11px]"
                >
                  <label className="flex items-center justify-between gap-2">
                    <span>{t("sub.osNotifications")}</span>
                    <Switch
                      checked={alertPrefs.osNotificationsEnabled}
                      onCheckedChange={(osNotificationsEnabled) =>
                        void handleUpdateAlertPrefs({
                          ...alertPrefs,
                          osNotificationsEnabled,
                        })
                      }
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2">
                    <span>{t("sub.dndEnabled")}</span>
                    <Switch
                      checked={alertPrefs.dndEnabled}
                      onCheckedChange={(dndEnabled) =>
                        void handleUpdateAlertPrefs({
                          ...alertPrefs,
                          dndEnabled,
                        })
                      }
                    />
                  </label>
                  {alertPrefs.dndEnabled && (
                    <div className="flex items-center gap-1">
                      <Input
                        type="time"
                        className="h-6 flex-1 px-1 text-[11px]"
                        value={alertPrefs.dndStart}
                        onChange={(e) =>
                          void handleUpdateAlertPrefs({
                            ...alertPrefs,
                            dndStart: e.target.value || "23:00",
                          })
                        }
                      />
                      <span>-</span>
                      <Input
                        type="time"
                        className="h-6 flex-1 px-1 text-[11px]"
                        value={alertPrefs.dndEnd}
                        onChange={(e) =>
                          void handleUpdateAlertPrefs({
                            ...alertPrefs,
                            dndEnd: e.target.value || "08:00",
                          })
                        }
                      />
                    </div>
                  )}
                </fieldset>
              )}

              {(monthlyTotals.length > 0 ||
                providers.some((p) => p.kind === "ledger") ||
                alerts.length > 0) && (
                <div className="space-y-1">
                  {monthlyTotals.length > 0 && (
                    <div className="flex items-center justify-between px-0.5 text-[11px] text-muted-foreground">
                      <span>{t("sub.monthlySummary")}</span>
                      <span className="font-medium text-foreground">
                        {monthlyTotals
                          .map(
                            (m) =>
                              `${m.currency === "CNY" ? "¥" : m.currency === "USD" ? "$" : `${m.currency} `}${m.monthlyAmount}`
                          )
                          .join(" + ")}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center gap-1">
                    <select
                      value={filterKind}
                      onChange={(e) =>
                        setFilterKind(
                          e.target.value as
                            | "all"
                            | "callable"
                            | "ledger"
                            | "alerts"
                        )
                      }
                      className="h-6 flex-1 rounded border bg-background px-1 text-[11px]"
                    >
                      <option value="all">{t("sub.filterAll")}</option>
                      <option value="callable">
                        {t("sub.filterCallable")}
                      </option>
                      <option value="ledger">{t("sub.filterLedger")}</option>
                      <option value="alerts">{t("sub.filterAlerts")}</option>
                    </select>
                    <select
                      value={sortBy}
                      onChange={(e) =>
                        setSortBy(
                          e.target.value as "default" | "alerts" | "expiry"
                        )
                      }
                      className="h-6 flex-1 rounded border bg-background px-1 text-[11px]"
                    >
                      <option value="default">{t("sub.sortDefault")}</option>
                      <option value="alerts">{t("sub.sortAlerts")}</option>
                      <option value="expiry">{t("sub.sortExpiry")}</option>
                    </select>
                  </div>
                </div>
              )}
            </div>
            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-0.5 p-1.5">
                {visibleLoginCards.length > 0 ? (
                  <>
                    <div className="px-2.5 pb-0.5 pt-1 text-[11px] text-muted-foreground">
                      {t("loginSection")}
                    </div>
                    {visibleLoginCards.map((card) => {
                      const usageEntry = card.find(
                        (item) => item.hasUsage && item.agentType
                      )
                      const loginKey = `login:${usageEntry?.agentType || card[0]?.agentType || card[0]?.loginId || ""}`
                      const badge = formatAlertBadge(loginKey)
                      const liveSummary = formatLiveSummary(loginKey)
                      return (
                        <button
                          key={card[0].loginId}
                          type="button"
                          onClick={() => {
                            setSelected(null)
                            setLoginId(card[0].loginId)
                          }}
                          className={cn(
                            "flex w-full items-center gap-1.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors",
                            selectedLogin === card
                              ? "bg-muted font-medium text-foreground"
                              : "text-foreground/80 hover:bg-muted/50 hover:text-foreground"
                          )}
                          title={card
                            .map((entry) => entry.agentName)
                            .join(" · ")}
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {card[0].label}
                          </span>
                          {renderTokenTotal(`login:${card[0].loginId}`)}
                          {badge ? (
                            <span
                              className={cn(
                                "shrink-0 rounded px-1 py-0.5 text-[10px] font-medium",
                                badge.severity === "critical"
                                  ? "bg-destructive/15 text-destructive"
                                  : badge.severity === "warning"
                                    ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                                    : "bg-blue-500/15 text-blue-600 dark:text-blue-400"
                              )}
                            >
                              {badge.label}
                            </span>
                          ) : liveSummary ? (
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              {liveSummary}
                            </span>
                          ) : null}
                        </button>
                      )
                    })}
                    <div className="my-1 border-t" />
                  </>
                ) : null}
                {loading ? (
                  <div className="flex justify-center py-6">
                    <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                  </div>
                ) : visibleProviders.length === 0 ? (
                  <div className="flex flex-col items-center gap-1 py-6 text-muted-foreground">
                    <Server className="h-6 w-6 opacity-40" />
                    <span className="text-[11px]">{t("noProviders")}</span>
                  </div>
                ) : (
                  visibleProviders.map((provider) => {
                    const key = `provider:${provider.id}`
                    const badge = formatAlertBadge(key)
                    const liveSummary = formatLiveSummary(key)
                    return (
                      <button
                        key={provider.id}
                        type="button"
                        onClick={() => selectProvider(provider.id)}
                        className={cn(
                          "flex w-full items-center gap-1.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors",
                          selected === provider.id
                            ? "bg-muted font-medium text-foreground"
                            : "text-foreground/80 hover:bg-muted/50 hover:text-foreground"
                        )}
                        title={provider.name}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {provider.name}
                        </span>
                        {renderTokenTotal(key)}
                        {badge ? (
                          <span
                            className={cn(
                              "shrink-0 rounded px-1 py-0.5 text-[10px] font-medium",
                              badge.severity === "critical"
                                ? "bg-destructive/15 text-destructive"
                                : badge.severity === "warning"
                                  ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                                  : "bg-blue-500/15 text-blue-600 dark:text-blue-400"
                            )}
                          >
                            {badge.label}
                          </span>
                        ) : liveSummary ? (
                          <span className="shrink-0 text-[10px] text-muted-foreground">
                            {liveSummary}
                          </span>
                        ) : provider.kind === "ledger" ? (
                          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                            {t("sub.ledgerBadge")}
                          </span>
                        ) : null}
                      </button>
                    )
                  })
                )}
              </div>
            </ScrollArea>
          </>
        }
      >
        {selectedLogin ? (
          (() => {
            const usageEntry = selectedLogin.find(
              (item) => item.hasUsage && item.agentType
            )
            const loginKey = `login:${usageEntry?.agentType || selectedLogin[0]?.agentType || selectedLogin[0]?.loginId || ""}`
            return (
              <LoginCardDetail
                key={selectedLogin[0].loginId}
                entries={selectedLogin}
                checkedAt={loginCheckedAt}
                onRecheck={() => void loadLogins()}
                subscription={subscriptions[loginKey]}
                subscriptionReadOnly={!canConfigure}
                otherAccounts={sharedUsage.filter(
                  (item) =>
                    !item.own &&
                    selectedLogin.some(
                      (entry) => entry.agentId === item.subject
                    )
                )}
                onSubscriptionChange={(next) => {
                  setSubscriptions((prev) => ({ ...prev, [loginKey]: next }))
                  void loadSubscriptionsAndAlerts()
                }}
              />
            )
          })()
        ) : selected === "new" || selected === "new-ledger" ? (
          <ProviderDetailForm
            key={selected}
            initialKind={selected === "new-ledger" ? "ledger" : "custom"}
            onSaved={afterSave}
            onCancel={() => setSelected(null)}
          />
        ) : selectedProvider ? (
          <ProviderDetailForm
            // 只读表单没有草稿，管理设备改过后按新内容重建。
            key={
              selectedProvider.read_only
                ? `${selectedProvider.id}:${selectedProvider.updated_at}`
                : selectedProvider.id
            }
            provider={selectedProvider}
            subscription={subscriptions[`provider:${selectedProvider.id}`]}
            usageState={usageByKey[`provider:${selectedProvider.id}`] ?? null}
            onSubscriptionChange={(next) => {
              setSubscriptions((prev) => ({
                ...prev,
                [`provider:${selectedProvider.id}`]: next,
              }))
              void loadSubscriptionsAndAlerts()
            }}
            onSaved={afterSave}
            onCancel={() => setSelected(null)}
          />
        ) : null}
      </SettingsSplit>
    </div>
  )
}

/**
 * 表单端点行：已知协议按 `resolveProviderProtocolUrls`（没有端点时主地址按 chat）
 * 取值，其余 `endpoints` 键作为「其他」行保留。
 */
function parseEndpoints(
  discoveryJson?: string | null,
  legacyApiUrl?: string | null
): EndpointRow[] {
  const urls = resolveProviderProtocolUrls({
    discovery_json: discoveryJson,
    api_url: legacyApiUrl,
  })
  const rows: EndpointRow[] = KNOWN_ENDPOINTS.filter((kind) => urls[kind]).map(
    (kind) => ({ kind, name: "", apiUrl: urls[kind] })
  )
  try {
    const endpoints = discoveryJson
      ? JSON.parse(discoveryJson)?.endpoints
      : null
    if (endpoints && typeof endpoints === "object") {
      for (const [name, endpoint] of Object.entries(endpoints)) {
        if ((KNOWN_ENDPOINTS as readonly string[]).includes(name)) continue
        const item = endpoint as { apiUrl?: string; api_url?: string } | null
        const apiUrl = String(item?.apiUrl || item?.api_url || "").trim()
        if (apiUrl) rows.push({ kind: "other", name, apiUrl })
      }
    }
  } catch {}
  return rows
}

/** 某类已知端点填写的地址（没有则空串）。 */
function urlOf(rows: EndpointRow[], kind: KnownEndpoint): string {
  return rows.find((row) => row.kind === kind)?.apiUrl.trim() ?? ""
}

export interface KeyGroupItem {
  id: string
  name: string
  key: string
  models: ProviderModel[]
}

function parseKeyGroups(
  discoveryJson?: string | null,
  fallbackApiKey?: string | null,
  fallbackModels?: ProviderModel[]
): KeyGroupItem[] {
  if (discoveryJson) {
    try {
      const parsed = JSON.parse(discoveryJson)
      const groups = parsed?.keyGroups || parsed?.groupKeys
      if (Array.isArray(groups) && groups.length > 0) {
        return groups.map(
          (
            item: {
              id?: string
              name?: string
              key?: string
              models?: unknown[]
            },
            idx: number
          ) => ({
            id: item.id || String(idx + 1),
            name: item.name || (idx === 0 ? "default" : `group-${idx + 1}`),
            key: item.key || "",
            // 落库时省略了与 id 相同的 name，按档案模型格式规范化回表单形态
            models: Array.isArray(item.models)
              ? item.models
                  .map(parseModelEntry)
                  .filter((m): m is ProviderModel => m != null)
              : idx === 0 && fallbackModels && fallbackModels.length > 0
                ? fallbackModels
                : [],
          })
        )
      }
    } catch {}
  }
  return [
    {
      id: "1",
      name: "default",
      key: fallbackApiKey?.trim() || "",
      models: fallbackModels && fallbackModels.length > 0 ? fallbackModels : [],
    },
  ]
}

/** 档案是否开启「经 Berth 代理」（`discovery_json.viaProxy`，后端同名字段）。 */
function parseViaProxy(discoveryJson?: string | null): boolean {
  if (!discoveryJson) return false
  try {
    return JSON.parse(discoveryJson)?.viaProxy === true
  } catch {
    return false
  }
}

/** 档案是否开启「在状态栏显示用量」（`discovery_json.showInStatusBar`，后端同名字段）。 */
function parseShowInStatusBar(discoveryJson?: string | null): boolean {
  if (!discoveryJson) return false
  try {
    return JSON.parse(discoveryJson)?.showInStatusBar === true
  } catch {
    return false
  }
}

function serializeDiscoveryConfig(
  endpoints: EndpointRow[],
  keyGroups: KeyGroupItem[],
  viaProxy: boolean,
  showInStatusBar: boolean,
  defaultApis: ModelApi[] | undefined,
  existingDiscoveryJson?: string | null
): string | null {
  let base: Record<string, unknown> = {}
  if (existingDiscoveryJson) {
    try {
      base = JSON.parse(existingDiscoveryJson) || {}
    } catch {}
  }
  const cleanEndpoints: Record<string, { apiUrl?: string }> = {}
  for (const row of endpoints) {
    const url = row.apiUrl.trim()
    const key = endpointKey(row)
    if (url && key) {
      cleanEndpoints[key] = { apiUrl: url }
    }
  }
  if (Object.keys(cleanEndpoints).length > 0) {
    base.endpoints = cleanEndpoints
  } else {
    delete base.endpoints
  }

  const cleanKeyGroups = keyGroups
    .map((item) => ({
      id: item.id,
      name: item.name.trim() || "default",
      key: item.key.trim(),
      models: item.models.filter((m) => m.id.trim() !== "").map(modelRecord),
    }))
    .filter((item) => item.name || item.key || item.models.length > 0)

  if (cleanKeyGroups.length > 0) {
    base.keyGroups = cleanKeyGroups
  } else {
    delete base.keyGroups
  }
  // 旧版本双写的同义字段；读取侧仍兼容旧档案，保存时清掉。
  delete base.groupKeys

  if (viaProxy) {
    base.viaProxy = true
  } else {
    delete base.viaProxy
  }
  if (showInStatusBar) {
    base.showInStatusBar = true
  } else {
    delete base.showInStatusBar
  }
  if (defaultApis?.length) {
    base.defaultApis = defaultApis
  } else {
    delete base.defaultApis
  }

  return Object.keys(base).length > 0 ? JSON.stringify(base) : null
}

/** 档案详情表单(新建/编辑统一共用)。 */
function ProviderDetailForm({
  provider,
  initialKind = "custom",
  subscription,
  usageState = null,
  onSubscriptionChange,
  onSaved,
  onCancel,
}: {
  provider?: ModelProviderInfo
  initialKind?: "custom" | "ledger"
  subscription?: ProviderSubscriptionPayload
  usageState?: UsageState | null
  onSubscriptionChange?: (next: ProviderSubscriptionPayload) => void
  onSaved: (id?: number) => Promise<void>
  onCancel: () => void
}) {
  const t = useTranslations("ModelProviderSettings")
  const isLedger = (provider?.kind ?? initialKind) === "ledger"
  const readOnly = provider?.read_only ?? false
  const [name, setName] = useState(provider?.name ?? "")
  const [website, setWebsite] = useState(provider?.website ?? "")
  const [subDraft, setSubDraft] = useState<ProviderSubscriptionPayload>(
    subscription ?? emptySubscriptionPayload()
  )
  useEffect(() => {
    setSubDraft(subscription ?? emptySubscriptionPayload())
  }, [subscription])
  // API 模式专属状态
  const [endpoints, setEndpoints] = useState<EndpointRow[]>(() => {
    const rows = parseEndpoints(provider?.discovery_json, provider?.api_url)
    return rows.length > 0 ? rows : [{ kind: "chat", name: "", apiUrl: "" }]
  })
  const [proxyAccess, setProxyAccess] = useState<ProxyAccess | null>(null)
  useEffect(() => {
    let alive = true
    getProxyAccess()
      .then((access) => alive && setProxyAccess(access))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  const [keyGroups, setKeyGroups] = useState<KeyGroupItem[]>(() =>
    parseKeyGroups(
      provider?.discovery_json,
      provider?.api_key,
      provider ? providerCatalogModels(provider) : []
    )
  )
  const [viaProxy, setViaProxy] = useState(() =>
    parseViaProxy(provider?.discovery_json)
  )
  const [showInStatusBar, setShowInStatusBar] = useState(() =>
    parseShowInStatusBar(provider?.discovery_json)
  )
  const [defaultApis, setDefaultApis] = useState(() =>
    providerDefaultApis(provider)
  )
  // 档位选项来自各 Agent 的 tool.json providerInjection.slots（并集），不认 Agent 名字。
  // 设置页管理本机的服务商，Agent 按本机认。
  const { agents } = useAgentProfiles(0)
  const modelDetails = useMemo(
    () => ({
      slotOptions: [
        ...new Set(agents.flatMap((agent) => agent.providerSlots ?? [])),
      ],
      defaultApis,
    }),
    [agents, defaultApis]
  )
  const [fetchingGroupId, setFetchingGroupId] = useState<string | null>(null)
  // 决策入口看已保存的档案：面板请求用后端存的地址与 Key，未保存的编辑不生效。
  const canDecide = Boolean(
    provider && resolveProviderProtocolUrls(provider).systemone
  )
  const [decisionModel, setDecisionModel] = useState<string | null>(null)

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [groupBalances, setGroupBalances] = useState<
    Record<string, UsageState>
  >({})
  const [groupBalanceLoading, setGroupBalanceLoading] = useState<
    Record<string, boolean>
  >({})

  /**
   * 按已填协议地址依次获取，每个协议只发一次请求。只有「该地址不提供列表」
   * 才换下一个协议；鉴权失败、限流、网络错误立即停，免得一次点击连发多次
   * 失败请求触发网关风控。
   */
  const handleFetchGroupModels = useCallback(
    async (group: KeyGroupItem) => {
      const attempts = (["chat", "claude", "gemini"] as const)
        .map((protocol) => ({
          protocol,
          apiUrl: urlOf(endpoints, protocol),
        }))
        .filter((attempt) => attempt.apiUrl)

      if (attempts.length === 0) {
        setError(t("protocolUrlRequired"))
        return
      }

      setFetchingGroupId(group.id)
      setError(null)
      let lastError: unknown = null
      let sawEmpty = false
      try {
        for (const attempt of attempts) {
          try {
            const fetched = await fetchProviderModels({
              protocol: attempt.protocol,
              apiUrl: attempt.apiUrl,
              apiKey: group.key.trim(),
            })
            if (fetched.length > 0) {
              const newModels = mergeFetchedModels(group.models, fetched)
              setKeyGroups((prev) =>
                prev.map((g) =>
                  g.id === group.id ? { ...g, models: newModels } : g
                )
              )
              toast.success(
                t("fetchGroupModelsSuccess", {
                  name: group.name || "default",
                  count: newModels.length,
                })
              )
              return
            }
            sawEmpty = true
          } catch (err: unknown) {
            lastError = err
            if (!isListingUnsupported(err)) break
          }
        }
        if (sawEmpty) {
          // 至少有一个地址返回了合法空目录,优先于其它地址的失败。
          setError(t("fetchModelsEmpty"))
        } else if (lastError) {
          setError(
            formatProviderFetchError(
              lastError,
              t as unknown as AppErrorTranslator
            )
          )
        }
      } finally {
        setFetchingGroupId(null)
      }
    },
    [endpoints, t]
  )

  /** API 模式下针对指定分组的密钥与已填写的协议 URL 查询余额 */
  const handleQueryGroupBalance = useCallback(
    async (group: KeyGroupItem) => {
      const effectiveUrl =
        urlOf(endpoints, "chat") ||
        urlOf(endpoints, "claude") ||
        urlOf(endpoints, "gemini")
      if (!effectiveUrl) {
        setError(t("protocolUrlRequired"))
        return
      }
      if (!group.key.trim()) {
        setError(t("apiKeyRequired"))
        return
      }

      setError(null)
      setGroupBalanceLoading((prev) => ({ ...prev, [group.id]: true }))
      try {
        const result = await fetchProviderBalance({
          apiUrl: effectiveUrl,
          apiKey: group.key.trim(),
          providerId: provider?.id ?? null,
          providerName: name.trim() || provider?.name || null,
        })
        setGroupBalances((prev) => ({ ...prev, [group.id]: result }))
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : t("balance.error"))
      } finally {
        setGroupBalanceLoading((prev) => ({ ...prev, [group.id]: false }))
      }
    },
    [endpoints, name, provider, t]
  )

  const handleAddKeyGroup = useCallback(() => {
    setKeyGroups((prev) => [
      ...prev,
      {
        id: String(Date.now()),
        name: `group-${prev.length + 1}`,
        key: "",
        models: [],
      },
    ])
  }, [])

  const handleDeleteKeyGroup = useCallback((id: string) => {
    setKeyGroups((prev) => {
      if (prev.length <= 1) return prev
      return prev.filter((g) => g.id !== id)
    })
  }, [])

  const handleUpdateKeyGroupName = useCallback(
    (id: string, newName: string) => {
      setKeyGroups((prev) =>
        prev.map((g) => (g.id === id ? { ...g, name: newName } : g))
      )
    },
    []
  )

  const handleUpdateKeyGroupKey = useCallback((id: string, newKey: string) => {
    setKeyGroups((prev) =>
      prev.map((g) => (g.id === id ? { ...g, key: newKey } : g))
    )
  }, [])

  const handleUpdateKeyGroupModels = useCallback(
    (id: string, newModels: ProviderModel[]) => {
      setKeyGroups((prev) =>
        prev.map((g) => (g.id === id ? { ...g, models: newModels } : g))
      )
    },
    []
  )

  const handleSubmit = useCallback(async () => {
    if (!name.trim()) {
      setError(t("nameRequired"))
      return
    }
    const websiteValue = website.trim() || null
    if (isLedger) {
      setSaving(true)
      setError(null)
      try {
        if (provider) {
          await updateModelProvider({
            id: provider.id,
            name: name.trim() !== provider.name ? name.trim() : undefined,
            apiUrl: "",
            apiKey: "",
            agentType: "",
            website:
              (websiteValue ?? "") !== (provider.website ?? "")
                ? (websiteValue ?? "")
                : undefined,
            kind: "ledger",
          })
          await saveProviderSubscription(`provider:${provider.id}`, subDraft)
          toast.success(t("editSuccess"))
          await onSaved(provider.id)
        } else {
          const created = await createModelProvider({
            name: name.trim(),
            apiUrl: "",
            apiKey: "",
            agentType: "",
            website: websiteValue,
            kind: "ledger",
          })
          await saveProviderSubscription(`provider:${created.id}`, subDraft)
          toast.success(t("createSuccess"))
          await onSaved(created.id)
        }
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : t("saveFailed"))
      } finally {
        setSaving(false)
      }
      return
    }
    // 旧 api_url 列存首个地址（已知协议优先），供旧读法回退。
    const effectiveUrl =
      KNOWN_ENDPOINTS.map((kind) => urlOf(endpoints, kind)).find(Boolean) ||
      endpoints.map((row) => row.apiUrl.trim()).find(Boolean)
    if (!effectiveUrl) {
      setError(t("protocolUrlRequired"))
      return
    }
    const endpointProblem = endpointError(endpoints)
    if (endpointProblem) {
      setError(t(endpointProblem))
      return
    }

    // 聚合所有分组模型
    const seen = new Set<string>()
    const allModels: ProviderModel[] = []
    for (const g of keyGroups) {
      for (const m of g.models) {
        const trimmedId = m.id.trim()
        if (trimmedId && !seen.has(trimmedId)) {
          seen.add(trimmedId)
          allModels.push(m)
        }
      }
    }
    const modelPayload = serializeModels(allModels)
    // 首个有效 key 保存在主 api_key 供向后兼容
    const effectiveApiKey =
      keyGroups.find((g) => g.key.trim().length > 0)?.key.trim() ?? ""
    const discoveryJsonValue = serializeDiscoveryConfig(
      endpoints,
      keyGroups,
      viaProxy,
      showInStatusBar,
      defaultApis,
      provider?.discovery_json
    )
    // 哪个 Agent 能用这份档案由端点 × 模型接口决定（启动档案按 tool.json apis 匹配），
    // 不再按 Agent 写白名单与逐 Agent 的模型副本；空 overlays 清掉旧版本留下的副本。
    const kindValue = "custom"

    setSaving(true)
    setError(null)
    try {
      if (provider) {
        await updateModelProvider({
          id: provider.id,
          name: name.trim() !== provider.name ? name.trim() : undefined,
          apiUrl: effectiveUrl,
          apiKey: effectiveApiKey,
          agentType: "",
          website:
            (websiteValue ?? "") !== (provider.website ?? "")
              ? (websiteValue ?? "")
              : undefined,
          model: modelPayload,
          agentAllowlist: [],
          overlays: [],
          kind: kindValue,
          discoveryJson: discoveryJsonValue,
        })
        toast.success(t("editSuccess"))
        await onSaved(provider.id)
      } else {
        const created = await createModelProvider({
          name: name.trim(),
          apiUrl: effectiveUrl,
          apiKey: effectiveApiKey,
          agentType: "",
          website: websiteValue,
          model: modelPayload || null,
          agentAllowlist: [],
          kind: kindValue,
          overlays: [],
          discoveryJson: discoveryJsonValue,
        })
        if (
          subDraft.subscription ||
          subDraft.quotaReset ||
          subDraft.resetCards.length > 0
        ) {
          await saveProviderSubscription(
            `provider:${created.id}`,
            subDraft
          ).catch(() => {})
        }
        toast.success(t("createSuccess"))
        await onSaved(created.id)
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("saveFailed"))
    } finally {
      setSaving(false)
    }
  }, [
    name,
    endpoints,
    keyGroups,
    viaProxy,
    showInStatusBar,
    defaultApis,
    website,
    provider,
    isLedger,
    subDraft,
    t,
    onSaved,
  ])

  const handleDelete = useCallback(async () => {
    if (!provider) return
    try {
      await deleteModelProvider(provider.id)
      toast.success(t("deleteSuccess"))
      setConfirmDelete(false)
      await onSaved()
    } catch (err: unknown) {
      const raw = err as Record<string, unknown>
      const msg =
        typeof raw?.message === "string"
          ? raw.message
          : err instanceof Error
            ? err.message
            : String(err)
      // 库里已删、前端仍缓存旧行时：当作删除成功并刷新名单
      if (/model provider not found/i.test(msg)) {
        toast.success(t("deleteSuccess"))
        setConfirmDelete(false)
        await onSaved()
        return
      }
      toast.error(msg)
    }
  }, [provider, onSaved, t])

  const websiteUrl = website.trim() || null

  return (
    <div className="flex h-full min-h-0 flex-col rounded-lg border">
      {provider && decisionModel ? (
        <DecisionPanel
          providerId={provider.id}
          model={decisionModel}
          open
          onOpenChange={(open) => {
            if (!open) setDecisionModel(null)
          }}
        />
      ) : null}
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-4 p-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="mp-name" className="text-xs font-medium">
                {t("providerName")}
              </label>
              <Input
                id="mp-name"
                readOnly={readOnly}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("providerNamePlaceholder")}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="mp-website" className="text-xs font-medium">
                {t("website")}
              </label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="mp-website"
                  readOnly={readOnly}
                  value={website}
                  onChange={(e) => setWebsite(e.target.value)}
                  placeholder={t("websitePlaceholder")}
                />
                {websiteUrl ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 shrink-0"
                    aria-label={t("website")}
                    onClick={() => void openUrl(websiteUrl)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                ) : null}
              </div>
            </div>
          </div>

          {!isLedger && (
            <div className="space-y-4">
              {/* 该服务商的按时间 × 模型 Token 用量（无数据时自动不显示） */}
              {provider ? (
                <ProviderTokenUsage providerKey={`provider:${provider.id}`} />
              ) : null}

              {/* 接口地址（按协议）：直接平铺，按需选填 */}
              <div className="space-y-2.5 rounded-lg border bg-muted/20 p-3">
                <span className="block text-xs font-medium text-foreground/90">
                  {t("protocolUrls")}
                </span>
                <EndpointList
                  rows={endpoints}
                  onChange={setEndpoints}
                  providerId={provider?.id}
                  access={proxyAccess}
                  readOnly={readOnly}
                />
                <fieldset
                  disabled={readOnly}
                  className="space-y-1 border-t pt-2.5"
                >
                  <span className="text-xs font-medium text-foreground/90">
                    {t("defaultApis")}
                  </span>
                  <ApiToggles
                    value={defaultApis}
                    label={(api) =>
                      t("defaultApiToggle", { api: API_LABELS[api] })
                    }
                    onChange={setDefaultApis}
                  />
                </fieldset>
              </div>

              {/* 经 Berth 代理启动：Agent 只拿到本机代理地址与占位令牌 */}
              <div className="flex items-center justify-between gap-3 rounded-lg border bg-muted/20 p-3">
                <label
                  htmlFor="mp-via-proxy"
                  className="text-xs font-medium text-foreground/90"
                >
                  {t("viaProxy")}
                </label>
                <Switch
                  id="mp-via-proxy"
                  checked={viaProxy}
                  disabled={readOnly}
                  onCheckedChange={setViaProxy}
                />
              </div>

              {/* 状态栏用量投影开关 */}
              <div className="flex items-center justify-between gap-3 rounded-lg border bg-muted/20 p-3">
                <label
                  htmlFor="mp-show-in-status-bar"
                  className="text-xs font-medium text-foreground/90"
                >
                  {t("showInStatusBar")}
                </label>
                <Switch
                  id="mp-show-in-status-bar"
                  checked={showInStatusBar}
                  disabled={readOnly}
                  onCheckedChange={setShowInStatusBar}
                />
              </div>

              {/* 分组密钥与模型列表 */}
              <div className="space-y-3">
                <span className="block text-xs font-medium text-foreground/90">
                  {t("keyGroupsSectionTitle")}
                </span>

                <div className="space-y-3">
                  {keyGroups.map((group) => (
                    <div
                      key={group.id}
                      className="space-y-3 rounded-lg border bg-muted/15 p-3"
                    >
                      {/* 分组卡片顶部：名称与删除 */}
                      <div className="flex items-center justify-between gap-2 border-b pb-2">
                        <Input
                          value={group.name}
                          readOnly={readOnly}
                          onChange={(e) =>
                            handleUpdateKeyGroupName(group.id, e.target.value)
                          }
                          placeholder={t("groupName")}
                          aria-label={t("groupName")}
                          className="h-7 w-40 text-xs"
                        />
                        {keyGroups.length > 1 && !readOnly ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                            onClick={() => handleDeleteKeyGroup(group.id)}
                            title={t("deleteGroup")}
                          >
                            <Trash2 className="mr-1 h-3.5 w-3.5" />
                            {t("deleteGroup")}
                          </Button>
                        ) : null}
                      </div>

                      {/* 分组 API 密钥与余额查询 */}
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <label className="text-xs font-medium text-foreground/90">
                            {t("groupKey")}
                          </label>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-[11px]"
                            disabled={
                              groupBalanceLoading[group.id] || !group.key.trim()
                            }
                            onClick={() => void handleQueryGroupBalance(group)}
                          >
                            {groupBalanceLoading[group.id] ? (
                              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                            ) : (
                              <Wallet className="mr-1 h-3 w-3" />
                            )}
                            {groupBalanceLoading[group.id]
                              ? t("balance.querying")
                              : t("balance.query")}
                          </Button>
                        </div>
                        <Input
                          value={group.key}
                          readOnly={readOnly}
                          onChange={(e) =>
                            handleUpdateKeyGroupKey(group.id, e.target.value)
                          }
                          placeholder={t("apiKeyPlaceholder")}
                          className="h-8 font-mono text-xs"
                        />
                        {groupBalances[group.id] ? (
                          <div className="pt-0.5">
                            {groupBalances[group.id].status === "ready" &&
                            groupBalances[group.id].windows.length > 0 ? (
                              <div className="text-xs text-muted-foreground">
                                {groupBalances[group.id].windows.map(
                                  (window) => {
                                    const parts = usageWindowParts(
                                      window,
                                      t as unknown as UsageTranslator
                                    )
                                    return (
                                      <span key={window.id} className="mr-3">
                                        {parts.usage}
                                        {parts.reset ? ` · ${parts.reset}` : ""}
                                      </span>
                                    )
                                  }
                                )}
                              </div>
                            ) : groupBalances[group.id].status ===
                              "unavailable" ? (
                              <p className="text-[11px] text-muted-foreground">
                                {groupBalances[group.id].diagnostics[0]
                                  ?.message || t("balance.unsupported")}
                              </p>
                            ) : groupBalances[group.id].status === "missing" ? (
                              <p className="text-[11px] text-muted-foreground">
                                {t("balance.notSignedIn")}
                              </p>
                            ) : (
                              <p className="text-[11px] text-red-400">
                                {groupBalances[group.id].diagnostics
                                  .map((d) => d.message)
                                  .join(" ") || t("balance.error")}
                              </p>
                            )}
                          </div>
                        ) : null}
                      </div>

                      {/* 分组专属模型列表 */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2">
                            <label className="text-xs font-medium text-foreground/90">
                              {t("groupModelList")}
                            </label>
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {t("modelsCount", { count: group.models.length })}
                            </span>
                          </div>
                          {readOnly ? null : (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-6 px-2 text-[11px]"
                              disabled={fetchingGroupId === group.id}
                              onClick={() => void handleFetchGroupModels(group)}
                            >
                              {fetchingGroupId === group.id ? (
                                <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                              ) : (
                                <CloudDownload className="mr-1 h-3 w-3" />
                              )}
                              {t("fetchModels")}
                            </Button>
                          )}
                        </div>
                        <ModelMappingEditor
                          details={modelDetails}
                          readOnly={readOnly}
                          value={group.models}
                          onChange={(m) =>
                            handleUpdateKeyGroupModels(group.id, m)
                          }
                          onDecide={
                            canDecide
                              ? (model) => setDecisionModel(model.id.trim())
                              : undefined
                          }
                        />
                      </div>
                    </div>
                  ))}

                  {readOnly ? null : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 w-full border-dashed gap-1 text-xs"
                      onClick={handleAddKeyGroup}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {t("addGroupKey")}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          )}

          <ProviderSubscriptionSection
            targetKey={provider ? `provider:${provider.id}` : null}
            value={subDraft}
            hasAutoUsage={false}
            websiteUrl={websiteUrl}
            usageState={usageState}
            defaultPlanOpen={isLedger && !provider}
            readOnly={readOnly}
            onDraftChange={setSubDraft}
            onUpdated={(next) => {
              setSubDraft(next)
              onSubscriptionChange?.(next)
            }}
          />
        </div>
      </ScrollArea>

      {/* 放在滚动区外：在顶部点「获取模型」失败也看得到 */}
      {error ? (
        <div
          role="alert"
          className="mx-3 mt-2 shrink-0 rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-400"
        >
          {error}
        </div>
      ) : null}

      {readOnly ? null : (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t p-3">
          {provider ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs text-destructive hover:text-destructive"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 className="mr-1 h-3.5 w-3.5" />
              {t("delete")}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={onCancel}
              disabled={saving}
            >
              {t("cancel")}
            </Button>
            <Button
              size="sm"
              onClick={() => void handleSubmit()}
              disabled={saving}
            >
              {saving && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              {provider ? t("save") : t("create")}
            </Button>
          </div>
        </div>
      )}

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("deleteConfirmMessage", { name: provider?.name ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleDelete()}>
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
