"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  collectLaunchbarInputs,
  validateLaunchbarConfig,
} from "@/components/launchbar/registry"
import type {
  LaunchbarConfig,
  LaunchbarItem,
} from "@/components/launchbar/types"
import {
  decodeRemoteEnvValue,
  REMOTE_ENV_ITEM_ID,
  useRemoteEnvOptions,
} from "@/components/launchbar/use-remote-env-options"
import { useAgentProfiles } from "@/hooks/use-agent-profiles"
import { toErrorMessage } from "@/lib/app-error"
import { listModelProviders } from "@/lib/api"
import {
  fetchLoginModels,
  isProviderVisibleForLaunchbar,
  launchModelOptions,
  listLoginCards,
  type LoginEntry,
  modelUsableBy,
  providerDefaultApis,
  providerCatalogModels,
  splitLaunchModelValue,
  type ProviderModel,
} from "@/lib/model-provider"
import { useProjectAgentSessions } from "@/sessions/project/use-project-agent-sessions"
import { createAndOpenPrimaryTerminalDetailed } from "@/lib/terminal/create-and-open-primary-terminal"
import { reportAgentLaunchAlert } from "@/lib/terminal/report-agent-launch-alert"
import { launchbar as loadLaunchbarFile } from "@/lib/transport/launchbar"
import type { AgentType, ModelProviderInfo } from "@/lib/types"
import { WORKSPACE_FILE_SAVED_EVENT } from "@/lib/workspace/workspace-file-events"
import { deviceOf } from "@/lib/transport/device"
import type { LaunchPreset } from "@/stores/agent-launch-store"

export const LAUNCHBAR_VALUES_STORAGE_PREFIX = "berth:launchbar-values:"
export const LAUNCHBAR_MODEL_PREF_STORAGE_PREFIX = "berth:launchbar-model-pref:"
/** 窗口 focus 触发 launchbar 刷新的冷却窗口（毫秒），防止切换目录后紧接着聚焦产生重复 RPC。 */
export const LAUNCHBAR_FOCUS_COOLDOWN_MS = 3_000

// 缓存：launchbar 配置加载在途请求去重表（按设备 + Agent 去重）。
// 派生来源：loadLaunchbarFile({ type: "load", agent }, device) 发起的在途 Promise。
// 失效方：对应请求 settle（resolve 或 reject）后立即从 Map 中移除。
const inflightLaunchbarLoads = new Map<
  string,
  Promise<Awaited<ReturnType<typeof loadLaunchbarFile>>>
>()

function loadLaunchbarDeduped(agent: string, device: number) {
  const key = `${device}\u0000${agent}`
  const existing = inflightLaunchbarLoads.get(key)
  if (existing) return existing
  const pending = loadLaunchbarFile({ type: "load", agent }, device).finally(
    () => {
      if (inflightLaunchbarLoads.get(key) === pending) {
        inflightLaunchbarLoads.delete(key)
      }
    }
  )
  inflightLaunchbarLoads.set(key, pending)
  return pending
}

export function getLaunchbarStorageKey(agentId: string): string {
  return `${LAUNCHBAR_VALUES_STORAGE_PREFIX}${agentId}`
}

export function getLaunchbarModelPrefStorageKey(agentId: string): string {
  return `${LAUNCHBAR_MODEL_PREF_STORAGE_PREFIX}${agentId}`
}

export interface StoredModelPreference {
  providerId: number | null
  modelId: string
  /** 选中的登录凭证卡（tool.json `logins`）；有值时 providerId 为 null。 */
  loginId?: string | null
}

export function loadStoredModelPreference(
  agentId: string
): StoredModelPreference | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(
      getLaunchbarModelPrefStorageKey(agentId)
    )
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const providerId =
        typeof parsed.providerId === "number"
          ? parsed.providerId
          : parsed.providerId === null
            ? null
            : undefined
      const modelId = typeof parsed.modelId === "string" ? parsed.modelId : ""
      const loginId = typeof parsed.loginId === "string" ? parsed.loginId : null
      if (providerId !== undefined) {
        return { providerId, modelId, loginId }
      }
    }
  } catch {
    // 忽略异常，降级为空
  }
  return null
}

export function saveStoredModelPreference(
  agentId: string,
  preference: StoredModelPreference
): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(
      getLaunchbarModelPrefStorageKey(agentId),
      JSON.stringify(preference)
    )
  } catch {
    // 存储满或被禁用时忽略
  }
}

export function loadStoredLaunchbarValues(
  agentId: string
): Record<string, string> {
  if (typeof window === "undefined") return {}
  try {
    const raw = window.localStorage.getItem(getLaunchbarStorageKey(agentId))
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const result: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") {
          result[k] = v
        }
      }
      return result
    }
  } catch {
    // 忽略异常，降级为空
  }
  return {}
}

export function saveStoredLaunchbarValues(
  agentId: string,
  values: Record<string, string>
): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(
      getLaunchbarStorageKey(agentId),
      JSON.stringify(values)
    )
  } catch {
    // 存储满或被禁用时忽略
  }
}

/** 会话选择不进 localStorage，避免下次误续接。 */
export function omitEphemeralLaunchbarValues(
  items: readonly LaunchbarItem[],
  values: Record<string, string>
): Record<string, string> {
  const skip = new Set(
    items
      .filter((item) => item.optionsFrom === "projectSessions")
      .map((item) => item.id)
  )
  if (skip.size === 0) return values
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(values)) {
    if (!skip.has(key)) next[key] = value
  }
  return next
}

// 服务商下拉的值：`login:<id>` = 登录凭证卡（不注入，CLI 用自己的登录）；
// 数字串 = API 服务商档案 id；空串 = 未选。
const LOGIN_PREFIX = "login:"
function vendorFromPreference(pref: StoredModelPreference | null): string {
  if (pref?.loginId) return `${LOGIN_PREFIX}${pref.loginId}`
  return pref?.providerId != null ? String(pref.providerId) : ""
}
function loginIdOf(vendor: string): string | null {
  return vendor.startsWith(LOGIN_PREFIX)
    ? vendor.slice(LOGIN_PREFIX.length)
    : null
}
function providerIdOf(vendor: string): number | null {
  return /^\d+$/.test(vendor) ? Number(vendor) : null
}

// 登录凭证模型会话内缓存（刷新启动栏时清空）；只缓存成功结果，失败下次重试。
// 取不到按空列表（交给 CLI 默认）。
const loginModelCache = new Map<string, Promise<ProviderModel[]>>()
function loadLoginModels(
  agentId: string,
  loginId: string,
  device: number
): Promise<ProviderModel[]> {
  const key = `${device}\u0000${agentId}\u0000${loginId}`
  let pending = loginModelCache.get(key)
  if (!pending) {
    pending = fetchLoginModels(agentId, loginId, device).then(
      ({ models }) => models
    )
    loginModelCache.set(key, pending)
    pending.catch(() => loginModelCache.delete(key))
  }
  return pending.catch(() => [])
}

function formatSessionOptionTime(value: string): string | null {
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return null
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  }).format(timestamp)
}

/** 存好的启动配置（专家、群成员的运行设置）。 */
export interface SavedLaunchConfig {
  inputs?: Record<string, string | boolean>
  provider?: number | string | null
  model?: string | null
}

/** 表单取初值、记下改动的地方。 */
interface FormStore {
  pref: () => StoredModelPreference | null
  savePref: (pref: StoredModelPreference) => void
  values: () => Record<string, string>
  saveValues: (values: Record<string, string>) => void
}

/** 启动用：按 Agent 记在 localStorage，下次启动沿用。 */
function localStore(key: string): FormStore {
  return {
    pref: () => loadStoredModelPreference(key),
    savePref: (pref) => saveStoredModelPreference(key, pref),
    values: () => loadStoredLaunchbarValues(key),
    saveValues: (values) => saveStoredLaunchbarValues(key, values),
  }
}

/** 编辑存好的配置用：只在这张表单里记，由调用方保存。 */
function savedStore(saved: SavedLaunchConfig): FormStore {
  const inputs = saved.inputs ?? {}
  const modelId =
    saved.model || (typeof inputs.model === "string" ? inputs.model : "")
  let values = Object.fromEntries(
    Object.entries(inputs).map(([key, value]) => [key, String(value)])
  )
  let pref: StoredModelPreference | null =
    modelId || saved.provider != null
      ? {
          providerId: saved.provider == null ? null : Number(saved.provider),
          modelId,
        }
      : null
  return {
    pref: () => pref,
    savePref: (next: StoredModelPreference) => {
      pref = next
    },
    values: () => values,
    saveValues: (next: Record<string, string>) => {
      values = next
    },
  }
}

export interface UseLaunchbarOptions {
  workingDirectory: string
  folderId?: number | null
  agentId: string | null
  agentType?: AgentType | null
  /** 预选的专家：填进 `optionsFrom: "experts"` 那一项，盖过上次记住的值。 */
  expert?: string | null
  /** 要继续的会话：填进 `optionsFrom: "projectSessions"` 那一项。 */
  session?: LaunchPreset["session"]
  /**
   * 编辑一份存好的配置：初值取自它，不读也不改「上次启动」记住的值。只在挂载时读一次，换配置要换 `key`。
   * 空对象是一份还没填的配置。
   */
  saved?: SavedLaunchConfig | null
  onLaunched?: () => void
  /** 启动前的前置步骤（如新建协作先建频道），返回追加的启动输入；抛错即中止启动。 */
  prepareLaunch?: () => Promise<Record<string, string | boolean>>
  /** 不开终端，把启动选择交给调用方（群页加 ACP 成员）；抛错即提示启动失败。 */
  launch?: (request: AgentLaunchChoice) => Promise<void>
}

/** 启动栏的一次选择：交给 launch.js 的输入与服务商注入（同终端启动）。 */
export interface AgentLaunchChoice {
  agentLaunchInputs: Record<string, string | boolean>
  providerId: number | null
  modelId: string | null
}

export function useLaunchbar({
  workingDirectory,
  folderId,
  agentId,
  agentType,
  expert,
  session,
  saved,
  onLaunched,
  prepareLaunch,
  launch,
}: UseLaunchbarOptions) {
  const tTerminal = useTranslations("Folder.terminal")
  const tProviders = useTranslations("ModelProviderSettings")
  const tProjectSessions = useTranslations("Folder.projectSessions")
  // 对方项目：工具、启动栏、服务商、登录凭证都读那台设备的，记住的取值也按设备分开。
  const device = deviceOf(folderId)
  const { agents: profileAgents, refresh: refreshProfiles } =
    useAgentProfiles(device)

  const [launchingCli, setLaunchingCli] = useState(false)
  const [launchingTerminal, setLaunchingTerminal] = useState(false)

  // 透明远程工作环境选择：仅在本机项目且非群组成员添加模式下启用，不写 localStorage。
  const remoteEnvOptions = useRemoteEnvOptions(device === 0 && !launch)
  const remoteEnvScopeKey = `${device}\u0000${folderId ?? ""}`
  const [remoteEnvSelection, setRemoteEnvSelection] = useState<{
    scopeKey: string
    value: string
  }>({ scopeKey: "", value: "" })
  const remoteEnvValue =
    remoteEnvSelection.scopeKey === remoteEnvScopeKey &&
    remoteEnvOptions.some((option) => option.value === remoteEnvSelection.value)
      ? remoteEnvSelection.value
      : ""
  const remoteEnvItem = useMemo<LaunchbarItem | null>(() => {
    if (device !== 0 || launch || remoteEnvOptions.length === 0) return null
    return {
      id: REMOTE_ENV_ITEM_ID,
      component: "select",
      label: tProjectSessions("remoteEnvLabel"),
      options: [
        { value: "", label: tProjectSessions("remoteEnvLocal") },
        ...remoteEnvOptions,
      ],
    }
  }, [device, launch, remoteEnvOptions, tProjectSessions])

  const handleRemoteEnvChange = useCallback(
    (value: string) => {
      setRemoteEnvSelection({ scopeKey: remoteEnvScopeKey, value })
    },
    [remoteEnvScopeKey]
  )

  const selectedProfile = useMemo(
    () => profileAgents.find((agent) => agent.id === agentId) ?? null,
    [profileAgents, agentId]
  )
  const selectedName = selectedProfile?.name ?? null
  const launchAgentId = selectedProfile?.id ?? null
  // 只在 launchAgentId 有值时使用。
  const storeKey =
    device === 0
      ? (launchAgentId ?? "")
      : `${launchAgentId ?? ""}@device:${device}`
  const [form] = useState(() => (saved ? savedStore(saved) : null))
  const store = useMemo(() => form ?? localStore(storeKey), [form, storeKey])
  const effectiveAgentType =
    (selectedProfile?.projectType as AgentType | undefined) ??
    agentType ??
    (launchAgentId as AgentType | null)

  const [launchbarItems, setLaunchbarItems] = useState<LaunchbarItem[] | null>(
    null
  )
  const [launchbarValues, setLaunchbarValues] = useState<
    Record<string, string>
  >({})
  const [launchbarDiagnostics, setLaunchbarDiagnostics] = useState<string[]>([])
  const launchbarLoadSequence = useRef(0)
  const lastLaunchbarRefreshRef = useRef<{ key: string; at: number } | null>(
    null
  )
  const inFlightRefreshKeyRef = useRef<string | null>(null)

  // 窗格模型偏好持久化（按 Agent 全局记忆）：
  // 仅在前端通过 localStorage 记忆，不写数据库 agent_setting。
  const [providers, setProviders] = useState<ModelProviderInfo[]>([])
  const [logins, setLogins] = useState<LoginEntry[]>([])
  const [paneVendor, setPaneVendor] = useState<string>(() =>
    launchAgentId ? vendorFromPreference(store.pref()) : ""
  )
  const paneLoginId = loginIdOf(paneVendor)
  const paneProviderId = providerIdOf(paneVendor)
  const [paneModelId, setPaneModelId] = useState<string>(() => {
    if (!launchAgentId) return ""
    return store.pref()?.modelId ?? ""
  })
  const lastAgentIdRef = useRef<string | null>(launchAgentId)
  const providerAgentType = selectedProfile?.providerAgentType ?? null
  const providerItem = useMemo(
    () =>
      launchbarItems?.find((item) => item.optionsFrom === "providerVendor") ??
      null,
    [launchbarItems]
  )

  useEffect(() => {
    let cancelled = false
    if (!providerItem) {
      setProviders([])
      setLogins([])
      return
    }
    void (async () => {
      try {
        const [all, loginEntries] = await Promise.all([
          listModelProviders(false, device).catch((error) => {
            if (!cancelled) {
              reportAgentLaunchAlert(
                tProviders("loadFailed"),
                toErrorMessage(error)
              )
            }
            return [] as ModelProviderInfo[]
          }),
          listLoginCards(device).catch(() => [] as LoginEntry[]),
        ])
        if (cancelled) return
        const visible = all.filter((provider) =>
          isProviderVisibleForLaunchbar(provider, {
            protocols: providerItem.protocols,
            ownerIds: [
              launchAgentId,
              providerAgentType,
              selectedProfile?.projectType,
            ].filter((id): id is string => Boolean(id)),
          })
        )
        const ownLogins = loginEntries.filter(
          (entry) => entry.agentId === launchAgentId
        )
        setProviders(visible)
        setLogins(ownLogins)

        const agentChanged = lastAgentIdRef.current !== launchAgentId
        lastAgentIdRef.current = launchAgentId
        const storedPref = launchAgentId ? store.pref() : null
        const available = new Set([
          ...ownLogins.map((entry) => `${LOGIN_PREFIX}${entry.loginId}`),
          ...visible.map((provider) => String(provider.id)),
        ])

        const own = form?.pref()
        if (form && own) {
          // 配置里只记服务商，不记用的是哪个登录：看谁的模型里有它，都没有取第一个
          if (own.providerId == null && !own.loginId && launchAgentId) {
            const models = await Promise.all(
              ownLogins.map((entry) =>
                loadLoginModels(launchAgentId, entry.loginId, device)
              )
            )
            if (cancelled) return
            const index = models.findIndex((list) =>
              list.some((model) => model.id === own.modelId)
            )
            const loginId = ownLogins[Math.max(index, 0)]?.loginId ?? null
            form.savePref({ ...own, loginId })
          }
          setPaneVendor(vendorFromPreference(form.pref()))
          return
        }
        // 偏好 → 当前值 → 首个登录凭证 → 首个 API 服务商；旧官方行 id 不在可见集里自然回落。
        setPaneVendor((current) => {
          const stored = vendorFromPreference(storedPref)
          if (available.has(stored)) return stored
          if (!agentChanged && available.has(current)) return current
          return [...available][0] ?? ""
        })
      } catch (error) {
        if (!cancelled) {
          setProviders([])
          setLogins([])
          reportAgentLaunchAlert(
            tProviders("loadFailed"),
            toErrorMessage(error)
          )
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    providerItem,
    launchAgentId,
    device,
    store,
    providerAgentType,
    selectedProfile?.projectType,
    tProviders,
    form,
  ])

  const selectedProvider = useMemo(
    () => providers.find((provider) => provider.id === paneProviderId) ?? null,
    [providers, paneProviderId]
  )
  const [loginModels, setLoginModels] = useState<ProviderModel[]>([])
  const loginSelected = paneLoginId != null
  useEffect(() => {
    if (!launchAgentId || !paneLoginId) {
      setLoginModels([])
      return
    }
    let cancelled = false
    void loadLoginModels(launchAgentId, paneLoginId, device).then((models) => {
      if (!cancelled) setLoginModels(models)
    })
    return () => {
      cancelled = true
    }
  }, [launchAgentId, paneLoginId, device])
  const providerApis = selectedProfile?.providerApis ?? null
  const providerModels = useMemo(() => {
    if (loginSelected) return loginModels
    if (!selectedProvider) return []
    // 只列这个 CLI 会说其接口的模型（tool.json providerInjection.apis）；模型没单独设
    // 接口时按档案默认接口算，与启动档案的选法一致，免得选得到却启动失败。
    const defaultApis = providerDefaultApis(selectedProvider)
    return providerCatalogModels(
      selectedProvider,
      providerAgentType ?? undefined
    )
      .map((model) =>
        model.apis?.length || !defaultApis
          ? model
          : { ...model, apis: defaultApis }
      )
      .filter((model) => modelUsableBy(model, providerApis))
  }, [
    loginSelected,
    loginModels,
    selectedProvider,
    providerAgentType,
    providerApis,
  ])
  // 同一模型在多个分组里时按分组拆成几项，值带分组 id（启动时拆回）。
  const modelOptions = useMemo(
    () =>
      launchModelOptions(
        loginSelected ? null : selectedProvider,
        providerModels
      ),
    [loginSelected, selectedProvider, providerModels]
  )
  const modelItemId = useMemo(
    () =>
      launchbarItems?.find(
        (item) => item.optionsFrom === "providerModels" || item.id === "model"
      )?.id ?? null,
    [launchbarItems]
  )

  useEffect(() => {
    if (!modelItemId) return
    const storedPref = launchAgentId ? store.pref() : null
    const officialDefault = modelOptions[0]?.value ?? ""

    let targetModel = officialDefault
    if (
      form &&
      storedPref?.modelId &&
      vendorFromPreference(storedPref) === paneVendor
    ) {
      // 存的是不带分组的模型 id；目录还没取到、取不到或已下架时照样留着，不悄悄换掉
      targetModel = (
        modelOptions.find((option) => option.value === storedPref.modelId) ??
        modelOptions.find(
          (option) =>
            splitLaunchModelValue(option.value).model === storedPref.modelId
        ) ?? { value: storedPref.modelId }
      ).value
    } else if (
      storedPref &&
      vendorFromPreference(storedPref) === paneVendor &&
      storedPref.modelId &&
      modelOptions.some((option) => option.value === storedPref.modelId)
    ) {
      targetModel = storedPref.modelId
    } else if (
      paneModelId &&
      modelOptions.some((option) => option.value === paneModelId)
    ) {
      targetModel = paneModelId
    }

    if (paneModelId !== targetModel) {
      setPaneModelId(targetModel)
    }
    setLaunchbarValues((current) => {
      if (current[modelItemId] === targetModel) return current
      const next = { ...current, [modelItemId]: targetModel }
      if (launchAgentId) {
        store.saveValues(
          omitEphemeralLaunchbarValues(launchbarItems ?? [], next)
        )
      }
      return next
    })

    if (launchAgentId && targetModel && paneVendor) {
      if (
        !storedPref ||
        vendorFromPreference(storedPref) !== paneVendor ||
        storedPref.modelId !== targetModel
      ) {
        store.savePref({
          providerId: paneProviderId,
          loginId: paneLoginId,
          modelId: targetModel,
        })
      }
    }
  }, [
    modelItemId,
    modelOptions,
    paneModelId,
    paneVendor,
    paneProviderId,
    paneLoginId,
    launchAgentId,
    store,
    form,
    launchbarItems,
  ])

  const handleModelChange = async (value: string) => {
    if (!modelItemId) return
    setPaneModelId(value)
    setLaunchbarValues((current) => {
      const next = { ...current, [modelItemId]: value }
      if (launchAgentId) {
        store.saveValues(
          omitEphemeralLaunchbarValues(launchbarItems ?? [], next)
        )
      }
      return next
    })
    if (launchAgentId) {
      store.savePref({
        providerId: paneProviderId,
        loginId: paneLoginId,
        modelId: value,
      })
    }
  }

  const handleVendorChange = (vendor: string) => {
    setPaneVendor(vendor)
    setPaneModelId("")
    if (launchAgentId) {
      store.savePref({
        providerId: providerIdOf(vendor),
        loginId: loginIdOf(vendor),
        modelId: "",
      })
    }
  }

  const refreshLaunchbar = useCallback(
    async (options?: {
      reason?: "effect" | "focus" | "file-saved" | "manual"
    }) => {
      const reason = options?.reason ?? "manual"
      const requestKey = `${device}\u0000${launchAgentId ?? ""}\u0000${expert ?? ""}`
      if (reason === "focus") {
        if (inFlightRefreshKeyRef.current === requestKey) return
        const last = lastLaunchbarRefreshRef.current
        if (
          last &&
          last.key === requestKey &&
          Date.now() - last.at < LAUNCHBAR_FOCUS_COOLDOWN_MS
        ) {
          return
        }
      }
      const sequence = ++launchbarLoadSequence.current
      inFlightRefreshKeyRef.current = requestKey
      void refreshProfiles()
      loginModelCache.clear()
      if (!launchAgentId) {
        setLaunchbarItems(null)
        setLaunchbarValues({})
        setLaunchbarDiagnostics([])
        if (inFlightRefreshKeyRef.current === requestKey) {
          inFlightRefreshKeyRef.current = null
        }
        return
      }
      try {
        const response = await loadLaunchbarDeduped(launchAgentId, device)
        if (sequence !== launchbarLoadSequence.current) return
        if (response.type !== "file") {
          throw new Error("unexpected launchbar response")
        }
        lastLaunchbarRefreshRef.current = {
          key: requestKey,
          at: Date.now(),
        }
        const config = response.file.config as LaunchbarConfig | null
        if (!config || !Array.isArray(config.items)) {
          setLaunchbarItems(null)
          setLaunchbarValues({})
          setLaunchbarDiagnostics(
            response.file.diagnostics
              .filter((item) => item.severity === "error")
              .map((item) => item.message)
          )
          return
        }
        const { items, diagnostics } = validateLaunchbarConfig(config)
        setLaunchbarItems(items)
        setLaunchbarDiagnostics(
          diagnostics.map((item) => `${item.itemId}: ${item.message}`)
        )

        const stored = launchAgentId ? store.values() : {}
        const initial: Record<string, string> = {}
        for (const item of items) {
          let val = ""
          if (item.component === "select") {
            val = item.defaultValue ?? ""
          } else if (item.defaultValue != null) {
            val = item.defaultValue
          } else if (item.component === "switch") {
            val = "false"
          }

          const savedVal = stored[item.id]
          if (
            savedVal !== undefined &&
            item.optionsFrom !== "projectSessions"
          ) {
            if (item.component === "select") {
              const staticOptions = item.options ?? []
              // 专家列表在加载时已填好（launchbar.rs），同静态选项一样核对：
              // 记住的专家被删 / 改名后不再提交，否则启动报 `expert …: missing`。
              if (
                savedVal === "" ||
                (item.optionsFrom != null && item.optionsFrom !== "experts") ||
                staticOptions.some((opt) => opt.value === savedVal)
              ) {
                val = savedVal
              }
            } else if (item.component === "switch") {
              if (savedVal === "true" || savedVal === "false") {
                val = savedVal
              }
            } else {
              val = savedVal
            }
          }
          if (expert && item.optionsFrom === "experts") val = expert
          initial[item.id] = val
        }
        setLaunchbarValues((current) => {
          const next = { ...initial }
          for (const item of items) {
            if (
              item.optionsFrom === "projectSessions" &&
              current[item.id] &&
              current[item.id] !== ""
            ) {
              next[item.id] = current[item.id]
            }
          }
          return next
        })
      } catch (cause: unknown) {
        if (sequence !== launchbarLoadSequence.current) return
        setLaunchbarItems(null)
        setLaunchbarDiagnostics([toErrorMessage(cause)])
      } finally {
        if (
          sequence === launchbarLoadSequence.current &&
          inFlightRefreshKeyRef.current === requestKey
        ) {
          inFlightRefreshKeyRef.current = null
        }
      }
    },
    [launchAgentId, device, store, refreshProfiles, expert]
  )

  useEffect(() => {
    void refreshLaunchbar({ reason: "effect" })
  }, [refreshLaunchbar])

  useEffect(() => {
    const onFocus = () => void refreshLaunchbar({ reason: "focus" })
    const onFileSaved = () => void refreshLaunchbar({ reason: "file-saved" })
    window.addEventListener("focus", onFocus)
    window.addEventListener(WORKSPACE_FILE_SAVED_EVENT, onFileSaved)
    return () => {
      window.removeEventListener("focus", onFocus)
      window.removeEventListener(WORKSPACE_FILE_SAVED_EVENT, onFileSaved)
    }
  }, [refreshLaunchbar])

  const handleLaunchValueChange = (id: string, value: string) => {
    setLaunchbarValues((current) => {
      const next = { ...current, [id]: value }
      if (launchAgentId) {
        store.saveValues(
          omitEphemeralLaunchbarValues(launchbarItems ?? [], next)
        )
      }
      return next
    })
  }

  const wantsProjectSessions = Boolean(
    launchbarItems?.some((item) => item.optionsFrom === "projectSessions")
  )
  const projectSessions = useProjectAgentSessions({
    folderId: folderId ?? 0,
    agentType: wantsProjectSessions ? (effectiveAgentType ?? null) : null,
    query: "",
    enabled: Boolean(folderId && wantsProjectSessions && effectiveAgentType),
  })

  const projectSessionItemIds = useMemo(
    () =>
      (launchbarItems ?? [])
        .filter((item) => item.optionsFrom === "projectSessions")
        .map((item) => item.id)
        .join("\0"),
    [launchbarItems]
  )

  useEffect(() => {
    if (!projectSessionItemIds) return
    const ids = projectSessionItemIds.split("\0")
    setLaunchbarValues((current) => {
      let changed = false
      const next = { ...current }
      for (const id of ids) {
        const preset = session?.id ?? ""
        if ((next[id] ?? "") !== preset) {
          next[id] = preset
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [folderId, launchAgentId, projectSessionItemIds, session?.id])

  const handleLaunchTerminal = async () => {
    setLaunchingTerminal(true)
    try {
      const result = await createAndOpenPrimaryTerminalDetailed({
        cwd: workingDirectory,
        folderId,
      })
      if (!result.terminalId) {
        throw new Error(tTerminal("createFailed"))
      }
      onLaunched?.()
    } catch (error) {
      reportAgentLaunchAlert(tTerminal("launchFailed"), toErrorMessage(error))
    } finally {
      setLaunchingTerminal(false)
    }
  }

  const { model, group } = splitLaunchModelValue(
    paneModelId || launchbarValues[modelItemId ?? ""] || ""
  )
  /** 表单现在的选择；启动项还没读到为 null。 */
  const choice: AgentLaunchChoice | null = launchbarItems && {
    agentLaunchInputs: {
      ...collectLaunchbarInputs(launchbarItems, launchbarValues),
      // launch.js 只认模型 id；分组单独交给后端选 Key
      ...(modelItemId && model ? { [modelItemId]: model } : {}),
    },
    providerId: paneProviderId,
    modelId: model || null,
  }

  const handleLaunchCli = async () => {
    if (!launchAgentId || !selectedName) return
    setLaunchingCli(true)
    try {
      const agentLaunchInputs = {
        ...choice?.agentLaunchInputs,
        ...(await prepareLaunch?.()),
      }
      if (launch) {
        await launch({
          agentLaunchInputs,
          providerId: paneProviderId,
          modelId: model || null,
        })
        onLaunched?.()
        return
      }
      const remoteEnv =
        device === 0 ? decodeRemoteEnvValue(remoteEnvValue) : null
      const result = await createAndOpenPrimaryTerminalDetailed({
        cwd: workingDirectory,
        folderId,
        title: selectedName,
        agentType: effectiveAgentType ?? undefined,
        agentContractId: launchAgentId,
        agentLaunchInputs,
        providerId: paneProviderId,
        modelId: model || null,
        providerGroup: group,
        ...(remoteEnv ? { remoteEnv } : {}),
      })
      if (!result.terminalId) {
        throw new Error(tTerminal("createFailed"))
      }
      onLaunched?.()
    } catch (error) {
      const rawDetail = toErrorMessage(error)
      const detail = rawDetail.includes("remoteEnv.winfspMissing")
        ? tTerminal("remoteEnvWinfspMissing")
        : rawDetail.includes("device.berthOutdated")
          ? tTerminal("remoteEnvBerthOutdated")
          : rawDetail
      reportAgentLaunchAlert(
        tTerminal("launchFailedNamed", { name: selectedName }),
        detail
      )
    } finally {
      setLaunchingCli(false)
    }
  }

  const renderedItems = useMemo(() => {
    const items = (launchbarItems ?? []).map((item) => {
      if (item.optionsFrom === "providerVendor") {
        return {
          ...item,
          options: [
            ...logins.map((entry) => ({
              value: `${LOGIN_PREFIX}${entry.loginId}`,
              label: entry.label,
            })),
            ...providers.map((provider) => ({
              value: String(provider.id),
              label: provider.name,
            })),
          ],
        }
      }
      if (item.optionsFrom === "providerModels" || item.id === "model") {
        return {
          ...item,
          options:
            form &&
            paneModelId &&
            !modelOptions.some((option) => option.value === paneModelId)
              ? [{ value: paneModelId, label: paneModelId }, ...modelOptions]
              : modelOptions,
        }
      }
      if (item.optionsFrom === "projectSessions") {
        const history = projectSessions.items
          .filter((row) => row.externalId)
          .map((row) => {
            const title = row.title?.trim() || tProjectSessions("untitledAgent")
            const when = formatSessionOptionTime(row.updatedAt)
            return {
              value: row.externalId as string,
              label: when ? `${title} · ${when}` : title,
            }
          })
        // 列表只有最近一页：要继续的会话不在里面时补上。
        if (session && !history.some((row) => row.value === session.id))
          history.unshift({
            value: session.id,
            label: session.title?.trim() || tProjectSessions("untitledAgent"),
          })
        return {
          ...item,
          options: [
            {
              value: "",
              label: tProjectSessions("launchbarNewSession"),
            },
            ...history,
          ],
        }
      }
      return item
    })
    return items.length > 0 ? items : null
  }, [
    launchbarItems,
    logins,
    providers,
    modelOptions,
    form,
    paneModelId,
    projectSessions.items,
    session,
    tProjectSessions,
  ])

  return {
    profileAgents,
    selectedProfile,
    selectedName,
    launchAgentId,
    effectiveAgentType,
    binding: {
      providerId: paneProviderId,
      loginId: paneLoginId,
      vendor: paneVendor,
      modelKey: paneModelId || null,
    },
    providers,
    providerModels,
    renderedItems,
    remoteEnvItem,
    remoteEnvValue,
    launchbarValues,
    choice,
    launchbarDiagnostics,
    launchingCli,
    launchingTerminal,
    busy: launchingCli || launchingTerminal,
    showLaunchButton: Boolean(launchAgentId && selectedName),
    handleValueChange: handleLaunchValueChange,
    handleRemoteEnvChange,
    handleVendorChange,
    handleModelChange,
    handleLaunchTerminal,
    handleLaunchCli,
    refreshLaunchbar,
  }
}
