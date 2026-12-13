/**
 * Hub 共享模型服务商配置（`provider`）：端到端加密同步、按需解密落地与各设备直连模型厂商。
 *
 * 安全与架构红线：
 * - 前端不接触任何明文加密细节，也不持有明文 API Key；
 * - 轻量目录流（`hubSyncList("provider")`）仅含显示名、类型、脱敏端点、模型列表与启用态；
 * - 加解密与本机密钥存储全部在 Rust 后端（`berth-core/src/commands/hub_sync.rs` + `keyring_store`）完成；
 * - 同步应用后本机直接调用模型厂商接口，Hub 绝不代理转发任何模型请求流量。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  canWriteHubSync,
  getHubSessionKey,
  hubSyncApplyProvider,
  hubSyncDeleteProvider,
  hubSyncList,
  hubSyncPublishProvider,
  hubSyncRefresh,
  hubSyncStatus,
  mergeCatalogSnapshotMonotonic,
  mergeSyncHeaderMonotonic,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
  type AppliedSharedProvider,
  type HubSyncStatus,
  type HubSyncWriteResult,
  type SharedProviderMeta,
  type SyncItemHeader,
} from "@/lib/transport"

/** 列表视图消费的共享服务商轻量摘要（绝不含任何密钥或认证头）。 */
export interface SharedProviderSummary {
  id: string
  revision: number
  seq: number
  name: string
  providerType: string
  baseUrl: string | null
  models: string[]
  enabled: boolean
  updatedAt: number
  updatedBy: string
}

/** 发布本机服务商配置到 Hub 的参数。 */
export interface PublishSharedProviderInput {
  providerId: number
  /** 信任设备间共享的端到端加密口令（不落盘、不发往 Hub）。 */
  passphrase: string
  /** 省略表示首次发布（后端生成全局唯一 UUID 且 `baseRev=0`）；更新已有条目时须同时提供 `baseRev`。 */
  sharedId?: string | null
  /** 显式更新已有共享条目时必须传入用户当前看到的基准版本号。 */
  baseRev?: number | null
  providerType?: string | null
  models?: string[] | null
  enabled?: boolean | null
}

/** 将 Hub 加密服务商配置解密并应用到本机的参数。 */
export interface ApplySharedProviderInput {
  id: string
  passphrase: string
  /** 若更新本机既有服务商档案则传其 ID，省略则新建本机档案。 */
  localProviderId?: number | null
}

/** 去重并清洗模型名称列表。 */
export function normalizeProviderModels(
  models?: readonly string[] | null
): string[] {
  if (!models || models.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of models) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/**
 * 将 Hub `provider` 轻量目录转换为前端展示列表（自动过滤软删除墓碑，启用项优先）。
 */
export function buildSharedProviderSummaries(
  headers: SyncItemHeader<SharedProviderMeta>[]
): SharedProviderSummary[] {
  const list: SharedProviderSummary[] = []
  for (const header of headers) {
    if (header.deleted) continue
    const meta = header.meta
    list.push({
      id: header.id,
      revision: header.revision,
      seq: header.seq,
      name: meta?.name?.trim() || header.id,
      providerType: meta?.providerType?.trim() || "custom",
      baseUrl: meta?.baseUrl?.trim() || null,
      models: normalizeProviderModels(meta?.models),
      enabled: meta?.enabled ?? true,
      updatedAt: meta?.updatedAt ?? header.updated_at,
      updatedBy: header.updated_by,
    })
  }

  list.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.id.localeCompare(b.id)
  })
  return list
}

/** 将本机服务商配置加密发布到 Hub（透传乐观锁 `Conflict` 与离线只读错误）。 */
export async function publishSharedProvider(
  input: PublishSharedProviderInput
): Promise<HubSyncWriteResult<SharedProviderMeta>> {
  if (!input.passphrase.trim()) {
    throw new Error("共享同步口令不能为空")
  }
  const sharedId = input.sharedId?.trim() || null
  if (sharedId && input.baseRev == null) {
    throw new Error("更新已有共享服务商时必须显式提供 baseRev")
  }
  return hubSyncPublishProvider({
    providerId: input.providerId,
    passphrase: input.passphrase,
    sharedId,
    baseRev: sharedId ? input.baseRev : null,
    providerType: input.providerType ?? null,
    models: input.models ? normalizeProviderModels(input.models) : null,
    enabled: input.enabled ?? null,
  })
}

/** 按需拉取加密信封并在后端解密落盘到本机服务商配置与密钥存储。 */
export async function applySharedProvider(
  input: ApplySharedProviderInput
): Promise<AppliedSharedProvider> {
  if (!input.passphrase.trim()) {
    throw new Error("共享同步口令不能为空")
  }
  return hubSyncApplyProvider({
    id: input.id,
    passphrase: input.passphrase,
    localProviderId: input.localProviderId ?? null,
  })
}

/** 乐观锁软删除 Hub 共享服务商配置（不动本机已导入的服务商档案）。 */
export async function deleteSharedProvider(params: {
  id: string
  baseRev?: number
}): Promise<HubSyncWriteResult<SharedProviderMeta>> {
  return hubSyncDeleteProvider(params.id, params.baseRev)
}

/**
 * React Hook：实时订阅 Hub `provider` 轻量目录与状态，提供发布/应用/删除封装。
 */
export function useSharedProviders() {
  const [status, setStatus] = useState<HubSyncStatus | null>(null)
  const [headers, setHeaders] = useState<SyncItemHeader<SharedProviderMeta>[]>(
    []
  )
  const [staleProviderIds, setStaleProviderIds] = useState<
    Record<string, number>
  >({})
  const sessionKeyRef = useRef<string | null>(null)
  const fetchSeqRef = useRef(0)

  useEffect(() => {
    let active = true
    let offs: Array<() => void> = []

    const fetchLatest = async () => {
      const reqSeq = ++fetchSeqRef.current
      try {
        const [nextStatus, nextHeaders] = await Promise.all([
          hubSyncStatus(),
          hubSyncList<SharedProviderMeta>("provider"),
        ])
        if (!active || reqSeq !== fetchSeqRef.current) return
        const nextKey = getHubSessionKey(nextStatus)
        const sameSession = sessionKeyRef.current === nextKey
        sessionKeyRef.current = nextKey
        setStatus(nextStatus)
        if (!sameSession) {
          setStaleProviderIds({})
        }
        setHeaders((prev) =>
          mergeCatalogSnapshotMonotonic(prev, nextHeaders, sameSession)
        )
      } catch {
        // 单机或未配置 Hub 时保持空列表，不影响本地服务商配置。
      }
    }

    void (async () => {
      try {
        // O03：先建立订阅，再拉取快照并单调合并，消灭组件挂载空窗漏更新。
        const unsubs = await Promise.all([
          subscribeHubSyncChanges<SharedProviderMeta>((header) => {
            if (!active || header.kind !== "provider") return
            setHeaders((prev) => mergeSyncHeaderMonotonic(prev, header))
            setStaleProviderIds((prev) => ({
              ...prev,
              [header.id]: Math.max(prev[header.id] ?? 0, header.revision),
            }))
          }),
          subscribeHubSyncCatalogSynced(() => {
            if (!active) return
            void fetchLatest()
          }),
          subscribeHubSyncStatus((next) => {
            if (!active) return
            const nextKey = getHubSessionKey(next)
            const changed =
              sessionKeyRef.current !== null &&
              sessionKeyRef.current !== nextKey
            sessionKeyRef.current = nextKey
            setStatus(next)
            if (changed) {
              setHeaders([])
              setStaleProviderIds({})
              void fetchLatest()
            }
          }),
        ])
        if (active) {
          offs = unsubs
        } else {
          for (const off of unsubs) off()
        }
      } catch {
        // 非桌面测试环境忽略订阅异常。
      }
      if (active) {
        await fetchLatest()
      }
    })()

    return () => {
      active = false
      for (const off of offs) off()
    }
  }, [])

  const providers = useMemo(
    () => buildSharedProviderSummaries(headers),
    [headers]
  )

  const acknowledgeProviderRefresh = useCallback((id: string) => {
    setStaleProviderIds((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])

  const publishLocalProvider = useCallback(
    async (input: PublishSharedProviderInput) => {
      const res = await publishSharedProvider(input)
      if (res.status === "applied") {
        setHeaders((prev) => [
          ...prev.filter((item) => item.id !== res.header.id),
          res.header,
        ])
      }
      return res
    },
    []
  )

  const deleteProvider = useCallback(
    async (params: { id: string; baseRev?: number }) => {
      const res = await deleteSharedProvider(params)
      if (res.status === "applied") {
        setHeaders((prev) => prev.filter((item) => item.id !== params.id))
      }
      return res
    },
    []
  )

  const refresh = useCallback(async () => {
    const nextStatus = await hubSyncRefresh()
    const nextHeaders = await hubSyncList<SharedProviderMeta>("provider")
    setStatus(nextStatus)
    setHeaders(nextHeaders)
    return nextStatus
  }, [])

  return {
    status,
    canWrite: canWriteHubSync(status),
    providers,
    staleProviderIds,
    acknowledgeProviderRefresh,
    publishLocalProvider,
    applySharedProvider,
    deleteSharedProvider: deleteProvider,
    refresh,
  }
}
