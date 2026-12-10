import { useEffect, useMemo, useState } from "react"
import { useShallow } from "zustand/react/shallow"
import { agentTypeForTool, useAgentProfiles } from "@/hooks/use-agent-profiles"
import { deviceOf } from "@/lib/transport/device"
import {
  listProjectSessionOverview,
  resolveProjectAgentSession,
} from "@/lib/api"
import {
  boundedDeviceReplica,
  replicaScopeFromFolderId,
} from "@/lib/replica/bounded-device-replica"
import type {
  DbConversationDetail,
  MessageTurn,
  ProjectSessionOverviewItem,
} from "@/lib/types"
import {
  exchangesOf,
  isLiveTranscriptWatched,
  loadTranscript,
  retainLiveTranscript,
  transcriptDetailOf,
} from "@/sessions/transcript-view-store"
import {
  retainConversationDetail,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

const LANE_LIMIT = 6
const TURN_LIMIT = 24
/** 最后活动在这之内的会话算「进行中」（外部启动的会话没有群成员绑定，只能看活动时间）。 */
const LIVE_MS = 5 * 60_000

export interface TrajectoryCall {
  /** 插件 `sessions.json` 声明的种类（command、edit…），没声明的为 `tool`。 */
  kind: string
  title: string
}

/** Rust 按声明写在工具调用上的种类与标题。 */
const TOOL_META_KEY = "berth.tool"

export interface TrajectoryTurn {
  key: string
  index: number
  prompt: string
  startedAt: string | null
  calls: TrajectoryCall[]
  answer: string | null
}

export interface TrajectoryLane {
  key: string
  item: ProjectSessionOverviewItem
  folderId: number
  live: boolean
  /** null = 转录还没加载到 */
  turns: TrajectoryTurn[] | null
}

const trimSlash = (path: string) => path.replace(/[\\/]+$/, "")

const startOfToday = () => {
  const day = new Date()
  day.setHours(0, 0, 0, 0)
  return day.getTime()
}

function text(turn: MessageTurn | null): string {
  if (!turn) return ""
  return turn.blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim()
}

const summaries = new WeakMap<DbConversationDetail, TrajectoryTurn[]>()

/** 今天的每一问：提问、工具调用（类型、一行标题、改到的文件）、回答开头。按转录对象缓存。 */
function summarize(detail: DbConversationDetail): TrajectoryTurn[] {
  const cached = summaries.get(detail)
  if (cached) return cached
  const since = startOfToday()
  const turns = exchangesOf(detail)
    .filter(
      (exchange) =>
        exchange.index > 0 &&
        Date.parse(
          exchange.stats.startedAt ?? exchange.prompt?.timestamp ?? ""
        ) >= since
    )
    .slice(-TURN_LIMIT)
    .map((exchange) => {
      const calls: TrajectoryCall[] = []
      for (const turn of exchange.process)
        for (const block of turn.blocks) {
          if (block.type !== "tool_use") continue
          const tool = block.meta?.[TOOL_META_KEY] as
            | { kind?: string; title?: string | null }
            | undefined
          calls.push({
            kind: tool?.kind ?? "tool",
            title: tool?.title ?? block.tool_name,
          })
        }
      const answer = text(exchange.answer)
      return {
        key: exchange.id,
        index: exchange.index,
        prompt: text(exchange.prompt).slice(0, 400),
        startedAt:
          exchange.stats.startedAt ?? exchange.prompt?.timestamp ?? null,
        calls,
        answer: answer ? answer.slice(0, 400) : null,
      }
    })
  summaries.set(detail, turns)
  return turns
}

/**
 * 缓存：会话（工具 id + 会话 id）→ 本地 conversation id；跨挂载复用，null = 解析不到。
 * 派生来源：listProjectSessionOverview 或 resolveProjectAgentSession 返回的会话映射。
 * 失效方：进程生命周期内随外部会话 id 稳定映射；收到新的非空 conversationId 时覆盖更新。
 */
const resolved = new Map<string, number | null>()

/**
 * 从每设备有界本地镜像读取项目轨迹会话概览（0ms 呈现，重启后可跨会话复用）。
 * 派生来源：listProjectSessionOverview 响应；
 * 失效方：远端刷新覆盖（原地 UPSERT）、30 天时间窗过期或单设备 100 MB LRU 淘汰。
 */
function readOverviewReplica(folderId: number): ProjectSessionOverviewItem[] {
  return (
    boundedDeviceReplica.get<ProjectSessionOverviewItem[]>(
      replicaScopeFromFolderId(folderId),
      "session_overview",
      String(folderId)
    )?.value ?? []
  )
}

function writeOverviewReplica(
  folderId: number,
  items: ProjectSessionOverviewItem[]
): void {
  boundedDeviceReplica.upsert(
    replicaScopeFromFolderId(folderId),
    "session_overview",
    String(folderId),
    items
  )
}

/** 清空轨迹概览与会话解析缓存（供单测隔离使用）。 */
export function clearTrajectoryCache(): void {
  boundedDeviceReplica.clearAll()
  resolved.clear()
}

/**
 * 轨迹：项目（含各 worktree）今天活动过、`accept` 认下的会话，每个会话今天的每一问。
 * 转录走会话阅读的共享 store（加载合并、按源文件变化自动重读），只订阅在跑的会话。
 * `refreshKey` 变了（Agent 起停、换状态）就重读会话列表；`enabled=false`（页面隐藏）时不发起网络请求。
 */
export function useTrajectory(
  folderId: number,
  family: { id: number; path: string }[],
  refreshKey: string,
  accept: (item: ProjectSessionOverviewItem) => boolean,
  enabled = true
): TrajectoryLane[] {
  // 工具 id → projectType 按项目所在设备的 profile 认；读到之前不解析，免得拿工具 id 去解析、把失败记住。
  const device = deviceOf(folderId)
  const profilesReady = useAgentProfiles(device).fresh
  const [items, setItems] = useState<ProjectSessionOverviewItem[]>(() =>
    readOverviewReplica(folderId)
  )
  const [ids, setIds] = useState<Record<string, number | null>>({})

  useEffect(() => {
    setItems(readOverviewReplica(folderId))
    return boundedDeviceReplica.onHydrated(() => {
      const hydrated = readOverviewReplica(folderId)
      if (hydrated.length > 0) {
        setItems((prev) => (prev.length > 0 ? prev : hydrated))
      }
    })
  }, [folderId])

  useEffect(() => {
    if (!enabled) return
    let disposed = false
    const since = startOfToday()
    listProjectSessionOverview(folderId, 30, since)
      .then((overview) => {
        if (disposed) return
        const nextItems = overview.items
          .filter(
            (item) => item.sessionId && item.updatedAt >= since && accept(item)
          )
          .slice(0, LANE_LIMIT)
        writeOverviewReplica(folderId, nextItems)
        setItems(nextItems)
      })
      .catch(() => {})
    return () => {
      disposed = true
    }
    // accept 每次渲染新建，按 refreshKey 重读
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderId, refreshKey, enabled])

  // 只认已打开的目录：解析别的目录会顺手打开 worktree，首页只读不该有这种副作用
  const folderOf = (item: ProjectSessionOverviewItem) =>
    family.find((folder) => trimSlash(folder.path) === trimSlash(item.cwd))
  const familyKey = family.map((folder) => folder.path).join("\n")

  useEffect(() => {
    if (!enabled || !profilesReady) return
    let disposed = false
    for (const item of items) {
      const key = `${item.agent}:${item.sessionId}`
      // 后端 `list_project_session_overview` 已批量附带本地 conversationId 时直接命中，省掉逐条 RPC。
      if (item.conversationId != null) {
        resolved.set(key, item.conversationId)
        setIds((prev) =>
          key in prev ? prev : { ...prev, [key]: item.conversationId! }
        )
        continue
      }
      const known = resolved.get(key)
      if (known !== undefined) {
        setIds((prev) => (key in prev ? prev : { ...prev, [key]: known }))
        continue
      }
      const folder = folderOf(item)
      const agentType = agentTypeForTool(item.agent, device)
      if (!folder || !agentType || !item.sessionId) continue
      resolveProjectAgentSession({
        folderId: folder.id,
        agentType,
        externalId: item.sessionId,
      })
        .then((result) => {
          const id =
            result.deleted || !result.sourceAvailable
              ? null
              : (result.conversation?.id ?? null)
          resolved.set(key, id)
          if (!disposed) setIds((prev) => ({ ...prev, [key]: id }))
        })
        .catch(() => {})
    }
    return () => {
      disposed = true
    }
    // folderOf 只依赖 family 的路径
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, familyKey, enabled, profilesReady, device])

  const now = Date.now()
  const lanes = items.flatMap((item) => {
    const folder = folderOf(item)
    if (!folder) return []
    const key = `${item.agent}:${item.sessionId}`
    return [
      {
        key,
        item,
        folderId: folder.id,
        live: item.liveMember != null || now - item.updatedAt < LIVE_MS,
        conversationId: ids[key] ?? null,
      },
    ]
  })

  const conversationIds = lanes.map((lane) => lane.conversationId)
  const liveKey = lanes
    .map((lane) => (lane.live ? lane.conversationId : null))
    .join(",")
  useEffect(() => {
    if (!enabled) return
    const stops: (() => void)[] = []
    for (const lane of lanes) {
      if (lane.conversationId == null) continue
      stops.push(retainConversationDetail(lane.conversationId))
      const hasCachedDetail = Boolean(transcriptDetailOf(lane.conversationId))
      // 本地已有详情且已由 retainLiveTranscript 监听源文件变化时，不再强制全量重读，直接展示缓存。
      const shouldForce =
        lane.live &&
        (!hasCachedDetail || !isLiveTranscriptWatched(lane.conversationId))
      if (!hasCachedDetail || shouldForce) {
        void loadTranscript(lane.conversationId, shouldForce)
      }
      if (lane.live) stops.push(retainLiveTranscript(lane.conversationId))
    }
    return () => stops.forEach((stop) => stop())
    // 只在会话集合、在跑状态或可见态变时重订
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationIds.join(","), liveKey, enabled])

  const details = useConversationRuntimeStore(
    useShallow((state) =>
      conversationIds.map((id) =>
        id == null ? null : (state.byConversationId.get(id)?.detail ?? null)
      )
    )
  )

  return useMemo(
    () =>
      lanes.map((lane, index) => ({
        key: lane.key,
        item: lane.item,
        folderId: lane.folderId,
        live: lane.live,
        turns: details[index] ? summarize(details[index]) : null,
      })),
    // lanes 每次渲染新建；内容由 items / ids / details 决定
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, ids, details, familyKey]
  )
}
