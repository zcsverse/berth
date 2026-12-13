/**
 * Hub 全局共享任务（`task`）：轻量目录流、按需详情读取与乐观锁保存。
 *
 * 架构边界：
 * - 复用通用同步底座 `hub_sync_list("task")` / `hub_sync_get_item` / `hub_sync_put_item` / `hub_sync_delete_item`，
 *   不另起同步路由，也不影响本地单机项目任务（`src/lib/agent/berth-tasks.ts`）；
 * - 列表视图只消费 `SyncItemHeader<SharedTaskMeta>`（0 正文下载），点开详情才触发 `loadSharedTaskDetail`；
 * - 所有写入/状态变更/项目绑定/删除均走 `baseRev` 乐观锁，完整透传 `Conflict` 与离线只读错误，绝不静默覆盖。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { randomUUID } from "@/lib/utils"
import {
  canWriteHubSync,
  getHubSessionKey,
  hubSyncDeleteItem,
  hubSyncGetItem,
  hubSyncList,
  hubSyncPutItem,
  hubSyncRefresh,
  hubSyncStatus,
  mergeCatalogSnapshotMonotonic,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
  type HubSyncStatus,
  type HubSyncWriteResult,
  type SyncItemHeader,
} from "@/lib/transport"

/** 全局共享任务生命周期阶段。 */
export type SharedTaskStage =
  | "idea"
  | "planning"
  | "active"
  | "blocked"
  | "review"
  | "done"
  | "cancelled"

/** `task` 轻量目录元数据（随目录流推送，绝不含长正文或完整计划）。 */
export interface SharedTaskMeta {
  title: string
  stage: SharedTaskStage
  /** 可选短摘要，用于列表展示。 */
  summary?: string
  /** 绑定的 `device_project` ID 列表（`0..N`，支持无项目任务）。 */
  projectIds: string[]
  updatedAt: number
}

/** `task` 按需读取的正文载荷（仅点开详情时经 `get_item` 拉取，自动走 304 缓存）。 */
export interface SharedTaskBody {
  /** 任务目标 / 计划 / 进展 / 验收正文（Markdown）。 */
  markdown: string
  /** 可选验收条目标记。 */
  acceptance?: string[]
}

/** 列表视图消费的轻量任务摘要（0 正文下载）。 */
export interface SharedTaskSummary {
  id: string
  revision: number
  seq: number
  title: string
  stage: SharedTaskStage
  summary: string | null
  projectIds: string[]
  updatedAt: number
  updatedBy: string
}

/** 按需加载的单条共享任务详情（保留完整原始 `rawMeta` / `rawBody` 以便字段级合并，不丢扩展字段）。 */
export interface SharedTaskDetail {
  summary: SharedTaskSummary
  body: SharedTaskBody
  /** 原始完整 `meta` 对象（含未知扩展嵌套字段）。 */
  rawMeta: Record<string, unknown>
  /** 原始完整 `body` 对象（含未知扩展嵌套字段）。 */
  rawBody: Record<string, unknown>
  /** 是否来自本地有界 LRU 缓存。 */
  fromCache: boolean
  /** 是否命中服务端 `304 Not Modified`（0 正文传输）。 */
  notModified: boolean
}

/** 新建全局共享任务参数。 */
export interface CreateSharedTaskInput {
  /** 可选指定稳定 ID；省略时自动生成 `task_<uuid>`。 */
  id?: string
  title: string
  stage?: SharedTaskStage
  summary?: string
  projectIds?: string[]
  markdown?: string
  acceptance?: string[]
}

/** 乐观锁更新全局共享任务参数。 */
export interface UpdateSharedTaskInput {
  id: string
  /** 乐观锁基准版本号（必须与 Hub 当前版本一致）。 */
  baseRev: number
  /** 需要更新的轻量元数据字段（在原始完整 `meta` 上做字段级合并，绝不丢弃未改动的扩展字段）。 */
  meta: Omit<SharedTaskMeta, "updatedAt"> & { updatedAt?: number }
  /**
   * 可选需要更新的正文字段；在原始完整 `body` 上做字段级合并，
   * 省略 `body` 或省略其中 `acceptance` 时均保留原值与全部未知嵌套字段。
   */
  body?: Partial<SharedTaskBody>
  /** 可选调用方已持有的原始完整 `meta`（省略时自动按需读取以保留扩展字段）。 */
  baseMeta?: Record<string, unknown>
  /** 可选调用方已持有的原始完整 `body`（省略时自动按需读取以保留扩展字段）。 */
  baseBody?: Record<string, unknown>
}

/** 绑定/解绑共享任务关联项目参数。 */
export interface BindSharedTaskProjectsInput {
  id: string
  baseRev: number
  meta: Omit<SharedTaskMeta, "projectIds" | "updatedAt">
  /** 目标绑定的 `device_project` ID 列表（传 `[]` 即解绑所有项目）。 */
  projectIds: string[]
  body?: SharedTaskBody
}

const VALID_STAGES = new Set<SharedTaskStage>([
  "idea",
  "planning",
  "active",
  "blocked",
  "review",
  "done",
  "cancelled",
])

/** 生成不绑定单项目目录的稳定全局任务 ID。 */
export function generateSharedTaskId(): string {
  return `task_${randomUUID()}`
}

/** 去重并清洗 `projectIds` 列表。 */
export function normalizeProjectIds(
  projectIds?: readonly string[] | null
): string[] {
  if (!projectIds || projectIds.length === 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of projectIds) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function normalizeStage(stage: unknown): SharedTaskStage {
  return typeof stage === "string" && VALID_STAGES.has(stage as SharedTaskStage)
    ? (stage as SharedTaskStage)
    : "idea"
}

function headerToSummary(
  header: SyncItemHeader<SharedTaskMeta>
): SharedTaskSummary {
  const meta = header.meta
  const title = meta?.title?.trim() || header.id
  const summary = meta?.summary?.trim() ? meta.summary.trim() : null
  return {
    id: header.id,
    revision: header.revision,
    seq: header.seq,
    title,
    stage: normalizeStage(meta?.stage),
    summary,
    projectIds: normalizeProjectIds(meta?.projectIds),
    updatedAt: meta?.updatedAt ?? header.updated_at,
    updatedBy: header.updated_by,
  }
}

/**
 * 将 Hub `task` 轻量目录转换为列表视图模型：
 * - 自动过滤软删除墓碑；
 * - 未传 `projectId` 返回全部全局任务（包含 `projectIds` 为空的无项目任务）；
 * - 传入 `projectId` 仅返回绑定到该共享项目的任务。
 */
export function buildSharedTaskSummaries(
  headers: SyncItemHeader<SharedTaskMeta>[],
  projectId?: string | null
): SharedTaskSummary[] {
  const filterProjectId = projectId?.trim() || null
  const list: SharedTaskSummary[] = []

  for (const header of headers) {
    if (header.deleted) continue
    const summary = headerToSummary(header)
    if (filterProjectId && !summary.projectIds.includes(filterProjectId)) {
      continue
    }
    list.push(summary)
  }

  list.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.id.localeCompare(b.id)
  })
  return list
}

/** 按需读取单条全局共享任务详情（自动携带缓存版本命中 304）。 */
export async function loadSharedTaskDetail(
  id: string
): Promise<SharedTaskDetail | null> {
  const read = await hubSyncGetItem<SharedTaskBody, SharedTaskMeta>("task", id)
  if (!read?.item || read.item.deleted) return null
  const rawMeta =
    read.item.meta && typeof read.item.meta === "object"
      ? ({
          ...(read.item.meta as unknown as Record<string, unknown>),
        } as Record<string, unknown>)
      : {}
  const rawBody =
    read.item.body && typeof read.item.body === "object"
      ? ({
          ...(read.item.body as unknown as Record<string, unknown>),
        } as Record<string, unknown>)
      : {}
  const body: SharedTaskBody = {
    markdown: typeof rawBody.markdown === "string" ? rawBody.markdown : "",
    ...(Array.isArray(rawBody.acceptance)
      ? {
          acceptance: rawBody.acceptance.filter(
            (item): item is string => typeof item === "string"
          ),
        }
      : {}),
  }
  return {
    summary: headerToSummary(read.item),
    body,
    rawMeta,
    rawBody,
    fromCache: read.fromCache,
    notModified: read.notModified,
  }
}

/** 新建全局共享任务（`baseRev = 0`，直写 Hub）。 */
export async function createSharedTask(
  input: CreateSharedTaskInput
): Promise<HubSyncWriteResult<SharedTaskMeta>> {
  const title = input.title.trim()
  if (!title) {
    throw new Error("任务标题不能为空")
  }
  const id = input.id?.trim() || generateSharedTaskId()
  const meta: SharedTaskMeta = {
    title,
    stage: normalizeStage(input.stage ?? "idea"),
    ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
    projectIds: normalizeProjectIds(input.projectIds),
    updatedAt: Date.now(),
  }
  const body: SharedTaskBody = {
    markdown: input.markdown ?? "",
    ...(input.acceptance ? { acceptance: input.acceptance } : {}),
  }
  return hubSyncPutItem<SharedTaskMeta>({
    kind: "task",
    id,
    baseRev: 0,
    meta,
    body,
  })
}

/**
 * 乐观锁更新全局共享任务（透传 `Conflict` 与离线只读错误，绝不静默覆盖）。
 *
 * 严格基于原始完整 `rawMeta` / `rawBody` 做字段级合并，保留 `summary`、`acceptance` 及任意未知扩展嵌套字段。
 */
export async function updateSharedTask(
  input: UpdateSharedTaskInput
): Promise<HubSyncWriteResult<SharedTaskMeta>> {
  const title = input.meta.title.trim()
  if (!title) {
    throw new Error("任务标题不能为空")
  }

  let baseMeta = input.baseMeta
  let baseBody = input.baseBody
  if (!baseMeta || !baseBody) {
    const existing = await loadSharedTaskDetail(input.id)
    if (!baseMeta) baseMeta = existing?.rawMeta ?? {}
    if (!baseBody) baseBody = existing?.rawBody ?? {}
  }

  const mergedMeta: Record<string, unknown> = {
    ...baseMeta,
    title,
    stage: normalizeStage(input.meta.stage),
    projectIds: normalizeProjectIds(input.meta.projectIds),
    updatedAt: Date.now(),
  }
  if (input.meta.summary !== undefined) {
    const trimmed = input.meta.summary.trim()
    if (trimmed) {
      mergedMeta.summary = trimmed
    } else {
      delete mergedMeta.summary
    }
  }

  const mergedBody: Record<string, unknown> = {
    ...baseBody,
  }
  if (input.body) {
    if (input.body.markdown !== undefined) {
      mergedBody.markdown = input.body.markdown
    }
    if (input.body.acceptance !== undefined) {
      mergedBody.acceptance = input.body.acceptance
    }
  }
  if (typeof mergedBody.markdown !== "string") {
    mergedBody.markdown = ""
  }

  return hubSyncPutItem<SharedTaskMeta>({
    kind: "task",
    id: input.id,
    baseRev: input.baseRev,
    meta: mergedMeta as unknown as SharedTaskMeta,
    body: mergedBody,
  })
}

/** 乐观锁更新共享任务关联的项目列表（传空数组即解绑全部项目，任务仍保留于全局视图）。 */
export async function bindSharedTaskProjects(
  input: BindSharedTaskProjectsInput
): Promise<HubSyncWriteResult<SharedTaskMeta>> {
  return updateSharedTask({
    id: input.id,
    baseRev: input.baseRev,
    meta: {
      ...input.meta,
      projectIds: normalizeProjectIds(input.projectIds),
    },
    body: input.body,
  })
}

/** 乐观锁软删除全局共享任务（透传 `Conflict` 与离线只读错误）。 */
export async function deleteSharedTask(params: {
  id: string
  baseRev: number
}): Promise<HubSyncWriteResult<SharedTaskMeta>> {
  return hubSyncDeleteItem<SharedTaskMeta>({
    kind: "task",
    id: params.id,
    baseRev: params.baseRev,
  })
}

/** 已打开详情的新鲜度状态（R07：同时覆盖单条 SSE 变更与重连目录追平）。 */
export type SharedDetailFreshness = "fresh" | "stale" | "deleted"

/**
 * 单调版本合入单条任务头（R06）：
 * - 比较 `(revision, seq)`，旧事件或重复事件绝不覆盖新版本；
 * - 保留软删除墓碑的版本依据，防止迟到的旧更新复活已删除记录。
 */
export function mergeTaskHeaderMonotonic(
  prev: SyncItemHeader<SharedTaskMeta>[],
  incoming: SyncItemHeader<SharedTaskMeta>
): SyncItemHeader<SharedTaskMeta>[] {
  const existing = prev.find((item) => item.id === incoming.id)
  if (
    existing &&
    (incoming.revision < existing.revision ||
      (incoming.revision === existing.revision && incoming.seq <= existing.seq))
  ) {
    return prev
  }
  const rest = prev.filter((item) => item.id !== incoming.id)
  return [...rest, incoming]
}

/**
 * 判定当前已打开任务详情相对于最新目录是否已过期或已删除（R07）。
 *
 * 无论远端变更来自 `hub-sync://change` 还是重连追平 `hub-sync://catalog-synced`，
 * 均可准确识别过期或删除，无需整库下载正文。
 */
export function evaluateTaskDetailFreshness(
  selected: Pick<SharedTaskDetail, "summary"> | null,
  headers: SyncItemHeader<SharedTaskMeta>[],
  staleDetailIds: Record<string, number>
): SharedDetailFreshness {
  if (!selected) return "fresh"
  const { id, revision } = selected.summary
  const matched = headers.find((item) => item.id === id)
  if (!matched || matched.deleted) {
    return "deleted"
  }
  if (matched.revision > revision) {
    return "stale"
  }
  const pushedRev = staleDetailIds[id]
  if (pushedRev !== undefined && pushedRev > revision) {
    return "stale"
  }
  return "fresh"
}

/**
 * React Hook：全局共享任务目录与实时增量同步。
 *
 * - 只消费轻量目录（0 正文下载），支持全局视图与按 `projectId` 筛选；
 * - 远端变更到达时自动刷新目录并在 `staleDetailIds` 中标记对应任务的新 `revision`，
 *   供当前已打开详情按需重拉。
 */
export function useSharedTasks(projectId?: string | null) {
  const [status, setStatus] = useState<HubSyncStatus | null>(null)
  const [headers, setHeaders] = useState<SyncItemHeader<SharedTaskMeta>[]>([])
  const [staleDetailIds, setStaleDetailIds] = useState<Record<string, number>>(
    {}
  )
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
          hubSyncList<SharedTaskMeta>("task"),
        ])
        if (!active || reqSeq !== fetchSeqRef.current) return
        const nextKey = getHubSessionKey(nextStatus)
        const sameSession = sessionKeyRef.current === nextKey
        sessionKeyRef.current = nextKey
        setStatus(nextStatus)
        if (!sameSession) {
          setStaleDetailIds({})
        }
        setHeaders((prev) =>
          mergeCatalogSnapshotMonotonic(prev, nextHeaders, sameSession)
        )
      } catch {
        // 单机或未配置 Hub 时保持空列表，不影响本地任务。
      }
    }

    void (async () => {
      try {
        // O03：先建立订阅，再拉取快照并单调合并，消灭组件挂载空窗漏更新。
        const unsubs = await Promise.all([
          subscribeHubSyncChanges<SharedTaskMeta>((header) => {
            if (!active || header.kind !== "task") return
            setHeaders((prev) => mergeTaskHeaderMonotonic(prev, header))
            setStaleDetailIds((prev) => ({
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
              setStaleDetailIds({})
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

  const tasks = useMemo(
    () => buildSharedTaskSummaries(headers, projectId),
    [headers, projectId]
  )

  const acknowledgeDetailRefresh = useCallback((id: string) => {
    setStaleDetailIds((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])

  const createTask = useCallback(async (input: CreateSharedTaskInput) => {
    const res = await createSharedTask(input)
    if (res.status === "applied") {
      setHeaders((prev) => mergeTaskHeaderMonotonic(prev, res.header))
    }
    return res
  }, [])

  const updateTask = useCallback(async (input: UpdateSharedTaskInput) => {
    const res = await updateSharedTask(input)
    if (res.status === "applied") {
      setHeaders((prev) => mergeTaskHeaderMonotonic(prev, res.header))
    }
    return res
  }, [])

  const bindProjects = useCallback(
    async (input: BindSharedTaskProjectsInput) => {
      const res = await bindSharedTaskProjects(input)
      if (res.status === "applied") {
        setHeaders((prev) => mergeTaskHeaderMonotonic(prev, res.header))
      }
      return res
    },
    []
  )

  const deleteTask = useCallback(
    async (params: { id: string; baseRev: number }) => {
      const res = await deleteSharedTask(params)
      if (res.status === "applied") {
        setHeaders((prev) => mergeTaskHeaderMonotonic(prev, res.header))
      }
      return res
    },
    []
  )

  const refresh = useCallback(async () => {
    const nextStatus = await hubSyncRefresh()
    const nextHeaders = await hubSyncList<SharedTaskMeta>("task")
    setStatus(nextStatus)
    setHeaders(nextHeaders)
    return nextStatus
  }, [])

  return {
    status,
    canWrite: canWriteHubSync(status),
    headers,
    tasks,
    staleDetailIds,
    acknowledgeDetailRefresh,
    loadDetail: loadSharedTaskDetail,
    createTask,
    updateTask,
    bindProjects,
    deleteTask,
    refresh,
  }
}
