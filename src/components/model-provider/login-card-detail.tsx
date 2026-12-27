"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { ExternalLink, Loader2, RefreshCw } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Switch } from "@/components/ui/switch"
import { ModelMappingEditor } from "@/components/model-provider/model-mapping-editor"
import { ProviderSubscriptionSection } from "@/components/model-provider/provider-subscription-section"
import { ProviderTokenUsage } from "@/components/model-provider/provider-token-usage"
import { WindowRow } from "@/components/layout/status-bar/status-bar-usage"
import {
  emptySubscriptionPayload,
  fetchLoginModels,
  saveLoginPresets,
  type LoginEntry,
  type LoginModel,
  type ProviderModel,
  type ProviderSubscriptionPayload,
} from "@/lib/model-provider"
import { openUrl } from "@/lib/platform"
import {
  fetchOfficialAccountUsage,
  readAccountUsage,
  setUsageVisibility,
  subscribeProviderUsageUpdated,
  type SharedUsage,
  type UsageState,
} from "@/lib/transport/usage"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"

interface CachedLoginModels {
  models: LoginModel[]
  presets: ProviderModel[]
  error: string | null
}

const MODELS_CACHE_KEY = "berth.loginModels.v3"
const modelsMemoryCache = new Map<string, CachedLoginModels>()

function readCachedModels(loginId: string): CachedLoginModels | null {
  const inMem = modelsMemoryCache.get(loginId)
  if (inMem) return inMem
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(MODELS_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Record<string, CachedLoginModels>
    const hit = parsed?.[loginId]
    if (hit && Array.isArray(hit.models) && Array.isArray(hit.presets)) {
      modelsMemoryCache.set(loginId, hit)
      return hit
    }
  } catch {
    // 忽略损坏缓存
  }
  return null
}

function writeCachedModels(loginId: string, data: CachedLoginModels): void {
  modelsMemoryCache.set(loginId, data)
  if (typeof window === "undefined") return
  try {
    const raw = window.localStorage.getItem(MODELS_CACHE_KEY)
    const map: Record<string, CachedLoginModels> = raw ? JSON.parse(raw) : {}
    map[loginId] = data
    window.localStorage.setItem(MODELS_CACHE_KEY, JSON.stringify(map))
  } catch {
    // 忽略存储异常
  }
}

/** 去掉来源前缀（如 `openai-codex/gpt-6-sol` → `gpt-6-sol`），用于展示与跨 Agent 去重。 */
function stripModelPrefix(id: string): string {
  const slash = id.lastIndexOf("/")
  return (slash >= 0 ? id.slice(slash + 1) : id).trim()
}

function canonicalModelKey(id: string): string {
  return stripModelPrefix(id).toLowerCase()
}

/** 仅供测试清理模块级缓存。 */
export function clearLoginModelsCache(): void {
  modelsMemoryCache.clear()
}

/** 固定一个对象：每次渲染都新建的话，没保存的填写会被冲掉。 */
const EMPTY_SUBSCRIPTION = emptySubscriptionPayload()

/** 一张订阅登录凭证卡：统一展示用量进度条、凭据状态与去重模型列表，不再按 Agent 重复平铺。 */
export function LoginCardDetail({
  entries,
  checkedAt,
  onRecheck,
  subscription,
  subscriptionReadOnly,
  otherAccounts = [],
  onSubscriptionChange,
}: {
  entries: LoginEntry[]
  checkedAt: Date | null
  onRecheck: () => void
  subscription?: ProviderSubscriptionPayload
  subscriptionReadOnly?: boolean
  /** 其他设备上登录的别的账号。 */
  otherAccounts?: SharedUsage[]
  onSubscriptionChange?: (next: ProviderSubscriptionPayload) => void
}) {
  const t = useTranslations("ModelProviderSettings")
  const format = useFormatter()
  const first = entries[0]

  // 选定主用量来源（声明了 hasUsage 的条目）
  const usageEntry = useMemo(
    () => entries.find((item) => item.hasUsage && item.agentType) ?? null,
    [entries]
  )
  // 选定主模型来源（优先已登录且声明了 models 的条目，否则取首个声明 models 的，再退 entries[0]）
  const primaryModelEntry = useMemo(
    () =>
      entries.find(
        (item) => item.hasModels && item.credentialPresent === true
      ) ??
      entries.find((item) => item.hasModels) ??
      entries[0] ??
      null,
    [entries]
  )
  const modelSourceEntries = useMemo(
    () => entries.filter((item) => item.hasModels),
    [entries]
  )

  const loginId = first?.loginId ?? ""

  const [usage, setUsage] = useState<UsageState | null>(null)
  const [usageError, setUsageError] = useState(false)
  const [loadingUsage, setLoadingUsage] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [showInStatusBar, setShowInStatusBar] = useState(
    usageEntry?.showInStatusBar !== false
  )

  const cached = loginId ? readCachedModels(loginId) : null
  const [models, setModels] = useState<LoginModel[]>(() => cached?.models ?? [])
  const [presets, setPresets] = useState<ProviderModel[]>(
    () => cached?.presets ?? []
  )
  const [modelError, setModelError] = useState<string | null>(
    () => cached?.error ?? null
  )
  const [loadingModels, setLoadingModels] = useState(false)
  const [presetsDirty, setPresetsDirty] = useState(false)
  const [savingPresets, setSavingPresets] = useState(false)

  useEffect(() => {
    setShowInStatusBar(usageEntry?.showInStatusBar !== false)
  }, [usageEntry?.showInStatusBar])

  // 打开卡片时直接从后端统一缓存回显用量，并订阅实时推送（0 额外网络请求）
  useEffect(() => {
    if (!usageEntry) return
    let cancelled = false
    if (typeof readAccountUsage === "function") {
      void readAccountUsage(false)
        .then((states) => {
          if (cancelled) return
          const matched = states.find(
            (item) => item.subject === usageEntry.agentId
          )
          if (matched) {
            setUsage(matched)
            setNow(Date.now())
          }
        })
        .catch(() => {})
    }
    let unsub: (() => void) | null = null
    if (typeof subscribeProviderUsageUpdated === "function") {
      void subscribeProviderUsageUpdated((updated) => {
        if (cancelled) return
        if (updated.subject === usageEntry.agentId) {
          setUsage(updated)
          setUsageError(false)
          setNow(Date.now())
        }
      }).then((fn) => {
        if (cancelled) fn()
        else unsub = fn
      })
    }
    return () => {
      cancelled = true
      unsub?.()
    }
  }, [usageEntry])

  const readModels = useCallback(async () => {
    if (!loginId || modelSourceEntries.length === 0) return
    setLoadingModels(true)
    setModelError(null)
    try {
      const results = await Promise.allSettled(
        modelSourceEntries.map((entry) =>
          fetchLoginModels(entry.agentId, entry.loginId)
        )
      )
      const fetchedByKey = new Map<string, LoginModel>()
      const presetList: ProviderModel[] = []
      const seenPresets = new Set<string>()
      const errors: string[] = []

      for (const res of results) {
        if (res.status === "rejected") {
          errors.push(toErrorMessage(res.reason))
          continue
        }
        const value = res.value
        if (value.error) errors.push(value.error)
        for (const model of value.models) {
          if (model.preset) {
            if (!seenPresets.has(model.id)) {
              seenPresets.add(model.id)
              presetList.push({ id: model.id, name: model.name })
            }
          } else {
            const cleanId = stripModelPrefix(model.id)
            if (!cleanId) continue
            const key = canonicalModelKey(cleanId)
            const prev = fetchedByKey.get(key)
            if (!prev || (prev.id.includes("/") && !model.id.includes("/"))) {
              fetchedByKey.set(key, {
                ...model,
                id: cleanId,
                name: stripModelPrefix(model.name || cleanId) || cleanId,
              })
            }
          }
        }
      }
      const fetchedList = Array.from(fetchedByKey.values())

      const nextError =
        fetchedList.length === 0 && errors.length > 0 ? errors[0] : null
      setModels(fetchedList)
      setPresets(presetList)
      setPresetsDirty(false)
      setModelError(nextError)
      writeCachedModels(loginId, {
        models: fetchedList,
        presets: presetList,
        error: nextError,
      })
    } finally {
      setLoadingModels(false)
    }
  }, [loginId, modelSourceEntries])

  // 有缓存时 0ms 秒开，绝不重复拉取；仅首次无缓存时拉取一次
  useEffect(() => {
    if (!loginId) return
    const existing = readCachedModels(loginId)
    if (existing) {
      setModels(existing.models)
      setPresets(existing.presets)
      setModelError(existing.error)
      setPresetsDirty(false)
      return
    }
    if (modelSourceEntries.length > 0) {
      void readModels()
    } else {
      setModels([])
      setPresets([])
      setModelError(null)
      setPresetsDirty(false)
    }
  }, [loginId, modelSourceEntries.length, readModels])

  const handleSavePresets = async () => {
    if (!primaryModelEntry) return
    setSavingPresets(true)
    try {
      const cleaned = presets.filter((model) => model.id.trim())
      await saveLoginPresets(
        primaryModelEntry.agentId,
        primaryModelEntry.loginId,
        cleaned
      )
      setPresets(cleaned)
      setPresetsDirty(false)
      if (loginId) {
        writeCachedModels(loginId, {
          models,
          presets: cleaned,
          error: modelError,
        })
      }
    } catch (error) {
      setModelError(toErrorMessage(error))
    } finally {
      setSavingPresets(false)
    }
  }

  const queryUsage = async () => {
    if (!usageEntry?.agentType) return
    setLoadingUsage(true)
    setUsageError(false)
    try {
      const next = await fetchOfficialAccountUsage({
        agentType: usageEntry.agentType,
      })
      setUsage(next)
      setNow(Date.now())
    } catch {
      setUsageError(true)
    } finally {
      setLoadingUsage(false)
    }
  }

  const toggleStatusBar = async (next: boolean) => {
    if (!usageEntry) return
    setShowInStatusBar(next)
    try {
      await setUsageVisibility(usageEntry.agentId, next)
    } catch {
      setShowInStatusBar(!next)
    }
  }

  if (!first) return null

  return (
    <div className="flex h-full min-h-0 flex-col rounded-lg border">
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-4 p-4">
          {/* 名称 + 官网 */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-xs font-medium">{t("providerName")}</label>
              <Input value={first.label} readOnly disabled />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium">{t("website")}</label>
              <div className="flex items-center gap-1.5">
                <Input value={first.website ?? ""} readOnly disabled />
                {first.website ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 shrink-0"
                    aria-label={t("website")}
                    onClick={() => void openUrl(first.website as string)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                ) : null}
              </div>
            </div>
          </div>

          {/* 紧贴名称下方的可视化用量进度条卡片（与状态栏弹层同款组件） */}
          {usageEntry ? (
            <section className="space-y-2.5 rounded-lg border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                  <span>{t("loginQueryUsage")}</span>
                  {usage?.planType ? (
                    <Badge variant="secondary" className="h-5 text-[10px]">
                      {usage.planType}
                    </Badge>
                  ) : null}
                </div>
                <div className="flex items-center gap-3">
                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor={`login-status-bar-${usageEntry.agentId}`}
                      className="text-[11px] text-muted-foreground"
                    >
                      {t("showInStatusBar")}
                    </label>
                    <Switch
                      id={`login-status-bar-${usageEntry.agentId}`}
                      checked={showInStatusBar}
                      onCheckedChange={(checked) =>
                        void toggleStatusBar(checked)
                      }
                    />
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    disabled={loadingUsage}
                    onClick={() => void queryUsage()}
                    aria-label={t("loginQueryUsage")}
                  >
                    <RefreshCw
                      className={cn(
                        "h-3.5 w-3.5",
                        loadingUsage && "animate-spin"
                      )}
                    />
                  </Button>
                </div>
              </div>
              {usageError ? (
                <p className="text-xs text-red-400">{t("loginUsageError")}</p>
              ) : usage && usage.windows.length > 0 ? (
                <div className="space-y-1.5">
                  {usage.windows.map((window) => (
                    <WindowRow key={window.id} window={window} now={now} />
                  ))}
                </div>
              ) : usage && usage.status !== "ready" ? (
                <p className="text-xs text-muted-foreground">
                  {t("loginUsageStatus", {
                    status: usage.status,
                    reason: usage.diagnostics
                      .map((item) => item.message)
                      .join(" "),
                  })}
                </p>
              ) : null}
            </section>
          ) : null}

          {otherAccounts.length > 0 ? (
            <section className="space-y-3 rounded-lg border bg-muted/20 p-3">
              <div className="text-xs font-medium">{t("otherAccounts")}</div>
              {otherAccounts.map((account) => (
                <div
                  key={`${account.device}:${account.updatedAt}`}
                  className="space-y-1.5"
                >
                  <div className="flex items-center gap-2 text-xs">
                    <span className="min-w-0 truncate">{account.device}</span>
                    {account.planType ? (
                      <Badge variant="secondary" className="h-5 text-[10px]">
                        {account.planType}
                      </Badge>
                    ) : null}
                    {account.updatedAt ? (
                      <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                        {format.relativeTime(account.updatedAt, now)}
                      </span>
                    ) : null}
                  </div>
                  {account.windows.map((window) => (
                    <WindowRow key={window.id} window={window} now={now} />
                  ))}
                </div>
              ))}
            </section>
          ) : null}

          {/* 按时间 × 模型的 Token 用量（来自 OTLP 遥测；无数据时自动不显示） */}
          {loginId ? (
            <ProviderTokenUsage providerKey={`login:${loginId}`} />
          ) : null}

          {/* 凭据状态（多 Agent 合并为一行紧凑徽章） */}
          <div className="flex flex-wrap items-center gap-2">
            {entries.map((entry) => (
              <Badge
                key={entry.agentId}
                variant="outline"
                className="gap-1.5 text-[11px] font-normal"
              >
                <span className="font-medium">{entry.agentName}</span>
                <span className="text-muted-foreground">·</span>
                <span>
                  {entry.credentialPresent === true
                    ? t("loginPresent")
                    : entry.credentialPresent === false
                      ? t("loginMissing")
                      : t("loginUnknown")}
                </span>
              </Badge>
            ))}
          </div>

          {/* 统一模型列表：无安全来源或无数据时不渲染该区块；展示全部去前缀 */}
          <section className="space-y-3 rounded-lg border bg-muted/15 p-3">
            {modelSourceEntries.length > 0 &&
            (loadingModels || models.length > 0) ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-foreground/90">
                    {t("loginFetchedModels")} ·{" "}
                    {t("modelsCount", { count: models.length })}
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    disabled={loadingModels}
                    onClick={() => void readModels()}
                  >
                    {loadingModels ? (
                      <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                    ) : (
                      <RefreshCw className="mr-1 h-3 w-3" />
                    )}
                    {t("loginModels")}
                  </Button>
                </div>
                {models.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {models.map((model) => (
                      <Badge
                        key={model.id}
                        variant="secondary"
                        title={model.name}
                        className="font-mono text-[11px] font-normal"
                      >
                        {model.id}
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-foreground/90">
                  {t("loginPresets")}
                </label>
                <Button
                  type="button"
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  disabled={!presetsDirty || savingPresets}
                  onClick={() => void handleSavePresets()}
                >
                  {savingPresets ? (
                    <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                  ) : null}
                  {t("loginPresetSave")}
                </Button>
              </div>
              <ModelMappingEditor
                value={presets}
                onChange={(next) => {
                  setPresets(next)
                  setPresetsDirty(true)
                }}
              />
            </div>
          </section>

          <ProviderSubscriptionSection
            targetKey={`login:${usageEntry?.agentType || first?.agentType || first?.loginId || ""}`}
            value={subscription ?? EMPTY_SUBSCRIPTION}
            hasAutoUsage={Boolean(usageEntry)}
            websiteUrl={first?.website ?? null}
            usageState={usage}
            readOnly={subscriptionReadOnly}
            onUpdated={onSubscriptionChange}
          />
        </div>
      </ScrollArea>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t p-3 text-[11px] text-muted-foreground">
        {checkedAt
          ? t("loginCheckedAt", { time: checkedAt.toLocaleTimeString() })
          : null}
        <Button
          variant="outline"
          size="sm"
          className="h-7 text-xs"
          onClick={onRecheck}
        >
          <RefreshCw className="mr-1 h-3 w-3" />
          {t("loginRecheck")}
        </Button>
      </div>
    </div>
  )
}
