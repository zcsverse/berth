"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react"
import {
  mergeGroupEvents,
  type GroupEvent,
  ensureGroupWatch,
  readTaskGroup,
  type DeliveryState,
  type GroupMember,
  type GroupRead,
  openExpertDm,
  PROJECT_GROUP,
} from "@/lib/agent/berth-group"
import { onDataChanged, spaceTopic } from "@/lib/data-watch"
import { toast } from "@/lib/notify"
import { onAgentChanged } from "@/lib/terminal/agent-panes"
import { useGroupWorkspaceStore } from "@/stores/group-workspace-store"

/** 后台进程空闲 10 分钟会退出；视图开着时隔一会儿确认一次（保活，不读数据）。 */
const WATCH_MS = 60_000

export interface TaskGroupState {
  env: NonNullable<GroupRead["env"]> | null
  name: string | null
  events: GroupEvent[]
  members: GroupMember[]
  delivery: Record<string, DeliveryState>
  /** 时间线之前还有更早的事件。 */
  more: boolean
  error: string | null
  loaded: boolean
  /** 立即再读一次（发送、开工之后）。 */
  refresh: () => void
  /** 往上翻：读最早一条之前的一页。 */
  loadOlder: () => void
}

type GroupData = Omit<TaskGroupState, "refresh" | "loadOlder">

const EMPTY: GroupData = {
  env: null,
  name: null,
  events: [],
  members: [],
  delivery: {},
  more: false,
  error: null,
  loaded: false,
}

/** 往上翻一页的条数。 */
const PAGE = 200

/**
 * 一个空间里一个群的数据。同一个群的群页、成员栏、交接面板读的是同一份：共用一个订阅，
 * 群目录有写入（消息、成员正在回答的过程）时推送过来才读。
 */
interface GroupFeed {
  folderId: number
  group: string
  data: GroupData
  listeners: Set<() => void>
  /** 视图激活中的持有者数；为 0 时停止订阅，数据保留供下次立即显示。 */
  holders: number
  cursor: number
  snapshot: string
  loading: Promise<void> | null
  again: boolean
  /** 往上翻在途。 */
  older: boolean
  stop: (() => void) | null
  subscribe: (listener: () => void) => () => void
}

const feeds = new Map<string, GroupFeed>()

function feedOf(folderId: number, group: string): GroupFeed {
  const key = `${folderId}\u0000${group}`
  let feed = feeds.get(key)
  if (!feed) {
    const listeners = new Set<() => void>()
    feed = {
      folderId,
      group,
      data: EMPTY,
      listeners,
      holders: 0,
      cursor: 0,
      snapshot: "",
      loading: null,
      again: false,
      older: false,
      stop: null,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    feeds.set(key, feed)
  }
  return feed
}

function update(feed: GroupFeed, patch: Partial<GroupData>) {
  feed.data = { ...feed.data, ...patch }
  for (const listener of feed.listeners) listener()
}

async function readOnce(feed: GroupFeed) {
  const after = feed.cursor
  const response = await readTaskGroup(
    feed.folderId,
    after,
    undefined,
    feed.group
  ).catch((cause: unknown) => ({
    ok: false as const,
    error: { message: String(cause) },
  }))
  if (!response.ok) {
    update(feed, {
      loaded: true,
      error: response.error.message,
    })
    return
  }
  const result = response.result
  const previous = feed.data.name
  // 群组换了（开工新建）：这批是新群 `after` 之后的，丢掉，下一轮从头读。
  const switched = result.name !== previous && after !== 0
  const patch: Partial<GroupData> = {}
  if (!feed.data.loaded) patch.loaded = true
  if (feed.data.error !== null) patch.error = null
  // 群组页是项目主页、常开；轮询多数时候什么都没变，内容相同就不更新，
  // 否则每 2 秒都会把整条时间线重画一遍。
  const members = result.members
  const snapshot = JSON.stringify([
    result.name,
    result.env ?? null,
    members,
    result.delivery,
  ])
  if (feed.snapshot !== snapshot) {
    feed.snapshot = snapshot
    patch.name = result.name
    patch.env = result.env ?? null
    patch.members = members
    patch.delivery = result.delivery
  }
  if (after === 0) patch.more = result.more ?? false
  if (switched) patch.events = []
  else if (after === 0) patch.events = result.events
  else if (result.events.length > 0)
    patch.events = mergeGroupEvents(feed.data.events, result.events)
  if (Object.keys(patch).length > 0) update(feed, patch)
  feed.cursor = switched ? 0 : Math.max(after, result.nextAfter)
  if (result.name && result.name !== previous && feed.holders > 0) {
    ensureWatch(feed)
  }
}

/** 往上翻：最早一条之前的一页并进时间线。 */
async function loadOlder(feed: GroupFeed) {
  const first = feed.data.events[0]?.seq
  if (!feed.data.more || first == null || feed.older) return
  feed.older = true
  try {
    const response = await readTaskGroup(
      feed.folderId,
      0,
      { before: first, limit: PAGE },
      feed.group
    )
    if (response.ok)
      update(feed, {
        events: mergeGroupEvents(feed.data.events, response.result.events),
        more: response.result.more ?? false,
      })
  } finally {
    feed.older = false
  }
}

/** 同一时刻只有一个读在途；在途时再要求读（刚发完消息），读完再补一次。 */
function load(feed: GroupFeed): Promise<void> {
  if (feed.loading) {
    feed.again = true
    return feed.loading
  }
  feed.loading = (async () => {
    do {
      feed.again = false
      await readOnce(feed)
    } while (feed.again)
  })().finally(() => {
    feed.loading = null
  })
  return feed.loading
}

function ensureWatch(feed: GroupFeed) {
  void ensureGroupWatch(feed.folderId).catch(() => {})
}

function start(feed: GroupFeed): () => void {
  const tick = () => {
    if (document.visibilityState === "visible") void load(feed)
  }
  tick()
  // 群消息、成员回答过程（`.live.json`）都在空间目录里：写了就推送
  const stopData = onDataChanged(spaceTopic(feed.folderId), tick)
  // hook 贴回回答、送达后立即重读
  const stopListening = onAgentChanged(tick)
  const watch = window.setInterval(() => {
    if (document.visibilityState === "visible" && feed.data.name) {
      ensureWatch(feed)
    }
  }, WATCH_MS)
  if (feed.data.name) ensureWatch(feed)
  document.addEventListener("visibilitychange", tick)
  return () => {
    stopData()
    window.clearInterval(watch)
    stopListening()
    document.removeEventListener("visibilitychange", tick)
  }
}

function hold(feed: GroupFeed): () => void {
  feed.holders += 1
  if (feed.holders === 1) feed.stop = start(feed)
  return () => {
    feed.holders -= 1
    if (feed.holders === 0) {
      feed.stop?.()
      feed.stop = null
    }
  }
}

/** 侧栏群组视图选中的群（{@link useGroupWorkspaceStore}）；没选过为 `main`。 */
export function useSelectedGroup(folderId: number) {
  return useGroupWorkspaceStore((state) =>
    state.folderId === folderId && state.group ? state.group : PROJECT_GROUP
  )
}

/** 当前选中群（或给定的 `group`，如私聊账本）的时间线、成员与送达状态：有激活视图且窗口可见时每 2 秒增量读一次。 */
export function useTaskGroup(
  folderId: number,
  active: boolean,
  group?: string
): TaskGroupState {
  const selected = useSelectedGroup(folderId)
  const feed = feedOf(folderId, group ?? selected)
  const data = useSyncExternalStore(
    feed.subscribe,
    () => feed.data,
    () => feed.data
  )
  useEffect(() => (active ? hold(feed) : undefined), [active, feed])
  const refresh = useCallback(() => void load(feed), [feed])
  const older = useCallback(() => void loadOlder(feed), [feed])
  return useMemo(
    () => ({ ...data, refresh, loadOlder: older }),
    [data, refresh, older]
  )
}

/** 已建好的私聊账本：`folderId\u0000专家` → 群键；建失败的不记，下次再建。 */
const dms = new Map<string, Promise<string | null>>()

/** 与专家私聊的账本群键：第一次用时让后端建好（`group.dm`）；`expert` 为 null 或还没建好时为 null。 */
export function useExpertDm(folderId: number, expert: string | null) {
  const key = expert ? `${folderId}\u0000${expert}` : null
  const [resolved, setResolved] = useState<{
    key: string
    name: string | null
  } | null>(null)
  useEffect(() => {
    if (!key || !expert) return
    let pending = dms.get(key)
    if (!pending) {
      pending = openExpertDm(folderId, expert)
        .then((response) => {
          if (response.ok) return response.result.name
          toast.error(response.error.message)
          return null
        })
        .catch((cause: unknown) => {
          toast.error(String(cause))
          return null
        })
        .then((name) => {
          if (!name) dms.delete(key)
          return name
        })
      dms.set(key, pending)
    }
    let alive = true
    void pending.then((name) => {
      if (alive) setResolved({ key, name })
    })
    return () => {
      alive = false
    }
  }, [folderId, expert, key])
  return resolved && resolved.key === key ? resolved.name : null
}
