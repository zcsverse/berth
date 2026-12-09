"use client"

import { useEffect } from "react"
import { create } from "zustand"
import { getConversationSourceRevision, getFolderConversation } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import type { DbConversationDetail } from "@/lib/types"
import { formatConversationTitle } from "@/lib/agent/conversation-title"
import { buildTranscriptTabId } from "@/lib/files/file-workspace-tab"
import {
  boundedDeviceReplica,
  replicaScopeFromFolderId,
} from "@/lib/replica/bounded-device-replica"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import {
  buildConversationDeltaCursor,
  mergeConversationDetail,
  retainConversationDetail,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

export { mergeConversationDetail }
import {
  buildExchanges,
  type ExchangeDetail,
  type ProcessFilter,
  type SessionExchange,
} from "@/sessions/exchanges"

/**
 * 会话阅读的共享状态：工具栏（FileWorkspaceHeader）、阅读区（TranscriptReader）
 * 与左侧“会话详情”面板不在同一棵组件树，按会话 id 在这里汇合。
 */

export interface TranscriptView {
  level: ExchangeDetail
  filter: ProcessFilter
  query: string
}

const DEFAULT_TRANSCRIPT_VIEW: TranscriptView = {
  level: "answers",
  filter: {
    thinking: true,
    tools: true,
    toolName: null,
    skill: null,
    errorsOnly: false,
  },
  query: "",
}

// 阅读模式记住上次选择，作为新打开会话的默认值。
const LEVEL_KEY = "berth.transcript.level"
const LEVELS: ExchangeDetail[] = ["prompts", "answers", "full"]

function loadDefaultView(): TranscriptView {
  try {
    const level = window.localStorage.getItem(LEVEL_KEY) as ExchangeDetail
    if (LEVELS.includes(level)) return { ...DEFAULT_TRANSCRIPT_VIEW, level }
  } catch {
    // 读不到就用内置默认。
  }
  return DEFAULT_TRANSCRIPT_VIEW
}

let defaultView =
  typeof window === "undefined" ? DEFAULT_TRANSCRIPT_VIEW : loadDefaultView()

function rememberLevel(level: ExchangeDetail): void {
  defaultView = { ...DEFAULT_TRANSCRIPT_VIEW, level }
  try {
    window.localStorage.setItem(LEVEL_KEY, level)
  } catch {
    // 持久化失败只影响下次默认值。
  }
}

interface TranscriptViewStore {
  views: Record<number, TranscriptView>
  errors: Record<number, string>
  updateView: (
    conversationId: number,
    update: (view: TranscriptView) => TranscriptView
  ) => void
}

export const useTranscriptViewStore = create<TranscriptViewStore>((set) => ({
  views: {},
  errors: {},
  updateView: (conversationId, update) =>
    set((state) => {
      const prev = state.views[conversationId] ?? defaultView
      const next = update(prev)
      if (next.level !== prev.level) rememberLevel(next.level)
      return { views: { ...state.views, [conversationId]: next } }
    }),
}))

export function useTranscriptView(conversationId: number): TranscriptView {
  return useTranscriptViewStore(
    (state) => state.views[conversationId] ?? defaultView
  )
}

const requests = new Map<number, Promise<void>>()
const exchangeCache = new WeakMap<object, SessionExchange[]>()

/** 会话 detail：与会话 tab 共用 conversation-runtime-store 的一份，不另存。 */
export function transcriptDetailOf(id: number): DbConversationDetail | null {
  return (
    useConversationRuntimeStore.getState().byConversationId.get(id)?.detail ??
    null
  )
}

export function useTranscriptDetailValue(
  id: number | null
): DbConversationDetail | null {
  return useConversationRuntimeStore((state) =>
    id == null ? null : (state.byConversationId.get(id)?.detail ?? null)
  )
}

function setDetail(id: number, detail: DbConversationDetail, persist = true) {
  useConversationRuntimeStore.getState().actions.storeDetail(id, detail)
  if (persist) {
    boundedDeviceReplica.upsert(
      replicaScopeFromFolderId(detail.summary?.folder_id ?? 0),
      "transcript",
      String(id),
      detail,
      { cursor: detail.source_epoch ?? detail.source_revision ?? null }
    )
  }
  useTranscriptViewStore.setState((state) => {
    if (!(id in state.errors)) return state
    const errors = { ...state.errors }
    delete errors[id]
    return { errors }
  })
  // 会话标签的标题打开时定下；读到更新后的会话标题（改名、自动标题回填）时跟上。
  const title = formatConversationTitle(detail.summary?.title)
  const tabId = buildTranscriptTabId(id)
  if (title)
    useWorkspaceFileStore
      .getState()
      .setFileTabs((tabs) =>
        tabs.some((tab) => tab.id === tabId && tab.title !== title)
          ? tabs.map((tab) =>
              tab.id === tabId ? { ...tab, title, description: title } : tab
            )
          : tabs
      )
}

function setError(id: number, error: string) {
  useTranscriptViewStore.setState((state) => ({
    errors: { ...state.errors, [id]: error },
  }))
}

/** 加载详情；同一会话的并发请求合并。`force` 忽略已有缓存；已有 `source_epoch` 或本地镜像时自动走增量拉取。 */
export function loadTranscript(id: number, force = false): Promise<void> {
  let existing = transcriptDetailOf(id)
  if (!force && existing) {
    return Promise.resolve()
  }
  if (!existing) {
    const replicated = boundedDeviceReplica.findByKey<DbConversationDetail>(
      "transcript",
      String(id)
    )?.value
    if (replicated) {
      // 重启/冷开场景：先 0ms 呈现本地有界镜像，再以镜像游标向远端增量追平。
      setDetail(id, replicated, false)
      existing = replicated
    }
  }
  const pending = requests.get(id)
  if (pending) return pending
  const cursor = buildConversationDeltaCursor(existing)
  const request = (
    cursor ? getFolderConversation(id, cursor) : getFolderConversation(id)
  )
    .then(
      (incoming) =>
        setDetail(
          id,
          mergeConversationDetail(transcriptDetailOf(id), incoming)
        ),
      (reason) => setError(id, toErrorMessage(reason))
    )
    .finally(() => requests.delete(id))
  requests.set(id, request)
  return request
}

/** 同一份详情只分段一次，阅读区与会话详情面板共用。 */
export function exchangesOf(
  detail: Pick<DbConversationDetail, "turns">
): SessionExchange[] {
  let exchanges = exchangeCache.get(detail)
  if (!exchanges) {
    exchanges = buildExchanges(detail.turns)
    exchangeCache.set(detail, exchanges)
  }
  return exchanges
}

export function useTranscriptDetail(conversationId: number) {
  const detail = useTranscriptDetailValue(conversationId)
  const error = useTranscriptViewStore(
    (state) => state.errors[conversationId] ?? null
  )

  useEffect(() => retainConversationDetail(conversationId), [conversationId])
  // 被淘汰后（detail 变回 null）再显示时重拉
  useEffect(() => {
    if (!detail) void loadTranscript(conversationId)
  }, [conversationId, detail])

  return {
    detail,
    error,
    reload: () => {
      useTranscriptViewStore.setState((state) => {
        const errors = { ...state.errors }
        delete errors[conversationId]
        return { errors }
      })
      void loadTranscript(conversationId, true)
    },
  }
}

// ponytail: 定时 stat 轮询；需要亚秒级延迟时改为后端文件 watcher 推事件
export const LIVE_POLL_MS = 2_000

/** 一路会话数据：手上的源文件版本（还没读到为空）与版本变了时的重读。 */
interface RevisionListener {
  current: () => string | null | undefined
  reload: () => Promise<unknown>
}

/** 会话 id → 监听者；每个会话只有一个计时器，正文与目录共用同一次版本查询。 */
const revisionWatchers = new Map<
  number,
  { listeners: Set<RevisionListener>; stop: () => void }
>()

function startRevisionPoller(
  id: number,
  listeners: Set<RevisionListener>
): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = async () => {
    const loaded = [...listeners].filter((listener) => listener.current())
    if (document.visibilityState === "visible" && loaded.length > 0) {
      const revision = await getConversationSourceRevision(id).catch(() => null)
      if (!stopped && revision) {
        await Promise.all(
          loaded
            .filter((listener) => listener.current() !== revision)
            .map((listener) => listener.reload())
        )
      }
    }
    if (!stopped) timer = setTimeout(tick, LIVE_POLL_MS)
  }
  timer = setTimeout(tick, LIVE_POLL_MS)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

/** 订阅会话源文件版本变化，返回退订；同一会话的所有订阅共用一个轮询。 */
export function watchSourceRevision(
  id: number,
  listener: RevisionListener
): () => void {
  let watcher = revisionWatchers.get(id)
  if (!watcher) {
    const listeners = new Set<RevisionListener>()
    watcher = { listeners, stop: startRevisionPoller(id, listeners) }
    revisionWatchers.set(id, watcher)
  }
  watcher.listeners.add(listener)
  return () => {
    const current = revisionWatchers.get(id)
    if (!current) return
    current.listeners.delete(listener)
    if (current.listeners.size === 0) {
      current.stop()
      revisionWatchers.delete(id)
    }
  }
}

/** 查询指定会话当前是否已有活跃的源文件版本轮询订阅（`retainLiveTranscript`）。 */
export function isLiveTranscriptWatched(conversationId: number): boolean {
  const watcher = revisionWatchers.get(conversationId)
  return Boolean(watcher && watcher.listeners.size > 0)
}

/** 订阅会话源文件的新写入（自动重读），返回退订；多处订阅同一会话只轮询一次。 */
export function retainLiveTranscript(conversationId: number): () => void {
  return watchSourceRevision(conversationId, {
    current: () => transcriptDetailOf(conversationId)?.source_revision,
    reload: () => loadTranscript(conversationId, true),
  })
}

/** 会话源文件有新写入时自动重读；多个视图订阅同一会话只轮询一次。 */
export function useTranscriptLiveSync(conversationId: number, enabled = true) {
  useEffect(() => {
    if (!enabled) return
    return retainLiveTranscript(conversationId)
  }, [conversationId, enabled])
}
