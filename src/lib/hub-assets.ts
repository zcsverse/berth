"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  canWriteHubSync,
  getHubSessionKey,
  hubSyncApplyAsset,
  hubSyncDeleteItem,
  hubSyncList,
  hubSyncListLocalAssets,
  hubSyncPublishAsset,
  hubSyncRefresh,
  hubSyncStatus,
  mergeCatalogSnapshotMonotonic,
  mergeSyncHeaderMonotonic,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
  type HubAssetKind,
  type HubSyncStatus,
  type LocalHubAssetsSnapshot,
  type SyncItemHeader,
} from "@/lib/transport"

export interface SharedExpertMeta {
  name?: string
  prompt?: string | null
  hasPrompt?: boolean
  skills?: string[]
  contentHash?: string
}

export interface SharedPromptMeta {
  name?: string
  sizeBytes?: number
  contentHash?: string
}

export interface SharedSkillMeta {
  name?: string
  description?: string | null
  fileCount?: number
  totalBytes?: number
  contentHash?: string
}

export interface SharedMcpMeta {
  name?: string
  fileCount?: number
  contentHash?: string
}

/** 单条资产与 Hub 的轻量 hash 比对状态（零正文下载）。 */
export type HubAssetSyncState = "synced" | "diff" | "hub_only" | "local_only"

function computeSyncState(
  localHash: string | null | undefined,
  hasLocal: boolean,
  hubHeader: SyncItemHeader<{ contentHash?: string }> | undefined
): HubAssetSyncState {
  if (!hubHeader) return "local_only"
  if (!hasLocal) return "hub_only"
  const hubHash = hubHeader.meta?.contentHash
  if (hubHash && localHash && hubHash !== localHash) return "diff"
  return "synced"
}

type SyncMap<M> = Map<
  string,
  { state: HubAssetSyncState; hubHeader?: SyncItemHeader<M> }
>

/** 本机与 Hub 两边按 id 合并出每项的同步状态。 */
function buildSyncMap<M extends { contentHash?: string }>(
  hub: SyncItemHeader<M>[],
  local: { id: string; contentHash: string | null }[]
): SyncMap<M> {
  const map: SyncMap<M> = new Map()
  const hubById = new Map(hub.map((h) => [h.id, h]))
  const localById = new Map(local.map((a) => [a.id, a]))
  for (const id of new Set([...hubById.keys(), ...localById.keys()])) {
    const item = localById.get(id)
    const header = hubById.get(id)
    map.set(id, {
      state: computeSyncState(item?.contentHash, Boolean(item), header),
      hubHeader: header,
    })
  }
  return map
}

function liveSorted<M>(headers: SyncItemHeader<M>[]): SyncItemHeader<M>[] {
  return headers
    .filter((h) => !h.deleted)
    .sort((a, b) => a.id.localeCompare(b.id))
}

const EMPTY_LOCAL: LocalHubAssetsSnapshot = {
  experts: [],
  prompts: [],
  skills: [],
  mcp: [],
}

/**
 * 专家 / 提示词 / Skills 的 Hub 轻量共享目录与本机资产管理 Hook：
 * - 只拉取轻量目录头（零正文下载），发布/应用按需执行；
 * - 实时监听 Hub 推送并按 `(revision, seq)` 单调合并，切域时整表替换。
 */
export function useSharedHubAssets() {
  const [status, setStatus] = useState<HubSyncStatus | null>(null)
  const [expertHeaders, setExpertHeaders] = useState<
    SyncItemHeader<SharedExpertMeta>[]
  >([])
  const [promptHeaders, setPromptHeaders] = useState<
    SyncItemHeader<SharedPromptMeta>[]
  >([])
  const [skillHeaders, setSkillHeaders] = useState<
    SyncItemHeader<SharedSkillMeta>[]
  >([])
  const [mcpHeaders, setMcpHeaders] = useState<SyncItemHeader<SharedMcpMeta>[]>(
    []
  )
  const [localAssets, setLocalAssets] =
    useState<LocalHubAssetsSnapshot>(EMPTY_LOCAL)
  const [loading, setLoading] = useState(true)
  const sessionKeyRef = useRef<string | null>(null)
  const fetchSeqRef = useRef(0)

  const reloadLocal = useCallback(async () => {
    try {
      const next = await hubSyncListLocalAssets()
      setLocalAssets({ ...next, mcp: next.mcp ?? [] })
    } catch {
      // 忽略测试或非桌面环境扫描错误
    }
  }, [])

  const syncAll = useCallback(async () => {
    const seq = ++fetchSeqRef.current
    try {
      const [nextStatus, experts, prompts, skills, mcp, local] =
        await Promise.all([
          hubSyncStatus(),
          hubSyncList<SharedExpertMeta>("expert"),
          hubSyncList<SharedPromptMeta>("prompt"),
          hubSyncList<SharedSkillMeta>("skill"),
          hubSyncList<SharedMcpMeta>("mcp"),
          hubSyncListLocalAssets().catch(() => EMPTY_LOCAL),
        ])
      if (seq !== fetchSeqRef.current) return
      const nextSession = getHubSessionKey(nextStatus)
      const sameSession = sessionKeyRef.current === nextSession
      sessionKeyRef.current = nextSession
      setStatus(nextStatus)
      setExpertHeaders((prev) =>
        mergeCatalogSnapshotMonotonic(prev, experts, sameSession)
      )
      setPromptHeaders((prev) =>
        mergeCatalogSnapshotMonotonic(prev, prompts, sameSession)
      )
      setSkillHeaders((prev) =>
        mergeCatalogSnapshotMonotonic(prev, skills, sameSession)
      )
      setMcpHeaders((prev) =>
        mergeCatalogSnapshotMonotonic(prev, mcp, sameSession)
      )
      // 旧宿主不返回 mcp
      setLocalAssets({ ...local, mcp: local.mcp ?? [] })
    } catch {
      // 离线或未配置时静默保持空态
    } finally {
      if (seq === fetchSeqRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    let offs: Array<() => void> = []
    void syncAll()
    void (async () => {
      try {
        const offStatus = await subscribeHubSyncStatus((next) => {
          if (!active) return
          const nextSession = getHubSessionKey(next)
          if (sessionKeyRef.current !== nextSession) {
            void syncAll()
          } else {
            setStatus(next)
          }
        })
        const offChange = await subscribeHubSyncChanges((header) => {
          if (!active) return
          if (header.kind === "expert") {
            setExpertHeaders((prev) =>
              mergeSyncHeaderMonotonic(
                prev,
                header as SyncItemHeader<SharedExpertMeta>
              )
            )
          } else if (header.kind === "prompt") {
            setPromptHeaders((prev) =>
              mergeSyncHeaderMonotonic(
                prev,
                header as SyncItemHeader<SharedPromptMeta>
              )
            )
          } else if (header.kind === "skill") {
            setSkillHeaders((prev) =>
              mergeSyncHeaderMonotonic(
                prev,
                header as SyncItemHeader<SharedSkillMeta>
              )
            )
          } else if (header.kind === "mcp") {
            setMcpHeaders((prev) =>
              mergeSyncHeaderMonotonic(
                prev,
                header as SyncItemHeader<SharedMcpMeta>
              )
            )
          }
        })
        const offSynced = await subscribeHubSyncCatalogSynced(() => {
          if (active) void syncAll()
        })
        offs = [offStatus, offChange, offSynced]
      } catch {
        // 忽略非桌面环境事件订阅错误
      }
    })()
    return () => {
      active = false
      for (const off of offs) off()
    }
  }, [syncAll])

  const sharedExperts = useMemo(
    () => liveSorted(expertHeaders),
    [expertHeaders]
  )
  const sharedPrompts = useMemo(
    () => liveSorted(promptHeaders),
    [promptHeaders]
  )
  const sharedSkills = useMemo(() => liveSorted(skillHeaders), [skillHeaders])
  const sharedMcp = useMemo(() => liveSorted(mcpHeaders), [mcpHeaders])

  const hubConfigured = Boolean(status?.configured)

  const expertSyncMap = useMemo(
    () => buildSyncMap(sharedExperts, localAssets.experts),
    [localAssets.experts, sharedExperts]
  )
  const promptSyncMap = useMemo(
    () => buildSyncMap(sharedPrompts, localAssets.prompts),
    [localAssets.prompts, sharedPrompts]
  )
  const skillSyncMap = useMemo(
    () => buildSyncMap(sharedSkills, localAssets.skills),
    [localAssets.skills, sharedSkills]
  )
  const mcpSyncMap = useMemo(
    () => buildSyncMap(sharedMcp, localAssets.mcp),
    [localAssets.mcp, sharedMcp]
  )

  const hubOnlyExperts = useMemo(() => {
    const localIds = new Set(localAssets.experts.map((a) => a.id))
    return sharedExperts.filter((h) => !localIds.has(h.id))
  }, [localAssets.experts, sharedExperts])

  const hubOnlySkills = useMemo(() => {
    const localIds = new Set(localAssets.skills.map((a) => a.id))
    return sharedSkills.filter((h) => !localIds.has(h.id))
  }, [localAssets.skills, sharedSkills])

  const hubOnlyMcp = useMemo(() => {
    const localIds = new Set(localAssets.mcp.map((a) => a.id))
    return sharedMcp.filter((h) => !localIds.has(h.id))
  }, [localAssets.mcp, sharedMcp])

  const publishAsset = useCallback(
    async (params: {
      assetKind: HubAssetKind
      id: string
      baseRev?: number
      includeSkills?: boolean
    }) => {
      const result = await hubSyncPublishAsset(params)
      await syncAll()
      return result
    },
    [syncAll]
  )

  const applyAsset = useCallback(
    async (params: {
      assetKind: HubAssetKind
      id: string
      includeSkills?: boolean
    }) => {
      const result = await hubSyncApplyAsset(params)
      await reloadLocal()
      return result
    },
    [reloadLocal]
  )

  const deleteSharedAsset = useCallback(
    async (assetKind: HubAssetKind, id: string, baseRev: number) => {
      const res = await hubSyncDeleteItem({
        kind: assetKind,
        id,
        baseRev,
      })
      if (res.status === "applied") {
        await syncAll()
      }
      return res
    },
    [syncAll]
  )

  const refresh = useCallback(async () => {
    try {
      await hubSyncRefresh()
    } catch {
      // 离线时仍允许刷新本地目录
    }
    await syncAll()
  }, [syncAll])

  return {
    status,
    hubConfigured,
    canWrite: canWriteHubSync(status),
    loading,
    sharedExperts,
    sharedPrompts,
    sharedSkills,
    hubOnlyExperts,
    hubOnlySkills,
    hubOnlyMcp,
    expertSyncMap,
    promptSyncMap,
    skillSyncMap,
    mcpSyncMap,
    localAssets,
    publishAsset,
    applyAsset,
    deleteSharedAsset,
    reloadLocal,
    refresh,
  }
}
