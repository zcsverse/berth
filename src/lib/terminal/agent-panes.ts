"use client"

import { useEffect } from "react"
import { create } from "zustand"
import { useShallow } from "zustand/react/shallow"
import { AGENT_CHANGED_EVENT } from "@/lib/api"
import { subscribe } from "@/lib/platform"
import {
  fetchTerminalInventory,
  onHostEventsMissed,
  rereadInventoryAfterChange,
} from "@/lib/terminal/terminal-inventory-query"
import { subscribeDevices, watchDeviceLines } from "@/lib/transport/device"
import type { TerminalAgentSignal, TerminalDescriptor } from "@/lib/types"

/** 协作总览里一个 pane 的状态；`exited` 来自 pane 进程退出，优先于协议状态。 */
export type PaneAgentState = "working" | "idle" | "attention" | "exited"

export interface AgentPaneRow {
  descriptor: TerminalDescriptor
  state: PaneAgentState
  /** 当前状态开始的毫秒时间戳；停下之后在 idle / attention 之间变化仍算同一轮，不变。 */
  since: number
  /** idle 是从工作中停下来的：没看过就有蓝点。首次读到就空闲的不算。 */
  finished?: boolean
}

const TERMINAL_INVENTORY_CHANGED_EVENT = "terminal://inventory-changed"
const DEVICE_NODE_EVENT = "device://node"
/** 读失败后隔这么久再试；平时不定时读，状态变化由宿主通知（`start_lifecycle_watcher`、Agent hook）。 */
const RETRY_MS = 10_000

export function paneAgentState(descriptor: TerminalDescriptor): PaneAgentState {
  if (descriptor.status !== "running") return "exited"
  // 旧 daemon 不报告状态时按空闲展示。
  return descriptor.agentSignal?.state ?? "idle"
}

/** terminalId → 用户已看过的那一轮停下的 `since`。 */
export type SeenAttention = Readonly<Record<string, number>>

function sameAgentSignal(
  a: TerminalAgentSignal | null | undefined,
  b: TerminalAgentSignal | null | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.state === b.state &&
    a.notification === b.notification &&
    a.stateChangedAt === b.stateChangedAt &&
    a.progressState === b.progressState &&
    a.progress === b.progress
  )
}

function sameLaunchInputs(
  a: Record<string, unknown> | null | undefined,
  b: Record<string, unknown> | null | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) {
      return false
    }
  }
  return true
}

/** 轻量字段浅比较两个终端描述符，替代 `JSON.stringify`，无变化时保留原引用。 */
export function sameTerminalDescriptor(
  a: TerminalDescriptor,
  b: TerminalDescriptor
): boolean {
  if (a === b) return true
  return (
    a.terminalId === b.terminalId &&
    a.backendInstanceId === b.backendInstanceId &&
    a.folderId === b.folderId &&
    a.ownership === b.ownership &&
    a.title === b.title &&
    a.initialCwd === b.initialCwd &&
    a.shell === b.shell &&
    a.status === b.status &&
    a.processId === b.processId &&
    a.createdAt === b.createdAt &&
    a.exitedAt === b.exitedAt &&
    a.agentId === b.agentId &&
    a.foregroundCommand === b.foregroundCommand &&
    a.cwd === b.cwd &&
    a.tail === b.tail &&
    a.targetRef === b.targetRef &&
    a.sessionId === b.sessionId &&
    sameAgentSignal(a.agentSignal, b.agentSignal) &&
    sameLaunchInputs(a.launchInputs, b.launchInputs)
  )
}

/**
 * 由本轮描述符与上一轮结果得出行。协议层 attention 用 termd 的变化时间；
 * 兜底层 working / idle 没有时间戳，取本端第一次观察到该状态的时刻。
 * 停下（工作中 → 空闲，或 attention）算一轮：停下后再来的 attention（如久等提醒）沿用这一轮的 `since`，
 * 看过的不会再亮；重新工作后才是下一轮。
 * ponytail: 停下只在本端看着时认得出，重启前后完成的不补蓝点；termd 给 idle 报变化时间后可改为按它判断。
 */
export function buildAgentPaneRows(
  descriptors: TerminalDescriptor[],
  previous: AgentPaneRow[],
  now: number
): AgentPaneRow[] {
  const before = new Map(
    previous.map((row) => [row.descriptor.terminalId, row])
  )
  // 每次唤醒都重建；行没变就复用旧对象、整表没变就复用旧数组，
  // 否则项目列表每一行的角标都会跟着重渲染。
  const rows = descriptors.map((descriptor) => {
    const state = paneAgentState(descriptor)
    const prior = before.get(descriptor.terminalId)
    const changedAt = descriptor.agentSignal?.stateChangedAt
    const stopped =
      prior != null && (prior.state === "attention" || prior.finished === true)
    const finished = state === "idle" && (prior?.state === "working" || stopped)
    const sameRound =
      prior != null &&
      (prior.state === "attention" && state === "attention"
        ? prior.descriptor.agentSignal?.stateChangedAt === changedAt
        : prior.state === state ||
          (stopped && (state === "idle" || state === "attention")))
    const since = sameRound
      ? prior.since
      : state === "attention" && changedAt
        ? changedAt * 1000
        : now
    return prior &&
      prior.state === state &&
      prior.since === since &&
      (prior.finished ?? false) === finished &&
      sameTerminalDescriptor(prior.descriptor, descriptor)
      ? prior
      : { descriptor, state, since, ...(finished ? { finished } : {}) }
  })
  return rows.length === previous.length &&
    rows.every((row, index) => row === previous[index])
    ? previous
    : rows
}

// 已读存本地：重新加载后看过的这一轮不再算未读（`since` 取自 termd，重载后不变）。
// ponytail: 关掉的终端不清理，每项只是 id → 时间戳；真变多再按清单修剪。
const SEEN_KEY = "berth.agentPanes.seen"

function loadSeen(): SeenAttention {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}")
    return value && typeof value === "object" ? (value as SeenAttention) : {}
  } catch {
    return {}
  }
}

interface AgentPaneStore {
  /** 全部项目的 pane 行（termd 清单顺序）。 */
  rows: AgentPaneRow[]
  seen: SeenAttention
}

/**
 * 项目列表、协作页与两个角标共用的唯一数据源。只在有消费者、窗口可见时，收到变化通知
 * 才读全部项目的终端清单（与共享 inventory 同一个合并请求），不写回 inventory，
 * 以免 agent 状态抖动触发标签页对账。
 */
export const useAgentPaneStore = create<AgentPaneStore>(() => ({
  rows: [],
  seen: loadSeen(),
}))

useAgentPaneStore.subscribe((state, previous) => {
  if (state.seen === previous.seen) return
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(state.seen))
  } catch {
    // 存不下只影响重载后的已读，忽略。
  }
})

let refCount = 0
let retryTimer: number | null = null
let stopListening: (() => void) | null = null

function isPageVisible(): boolean {
  return (
    typeof document === "undefined" ||
    (!document.hidden && document.visibilityState !== "hidden")
  )
}

function subscribeAsyncEvent(event: string, handler: () => void): () => void {
  let disposed = false
  let dispose: (() => void) | null = null
  void subscribe<unknown>(event, handler)
    .then((unsubscribe) => {
      if (disposed) unsubscribe()
      else dispose = unsubscribe
    })
    .catch(() => {
      // 订阅不上时靠回到前台与显式刷新。
    })
  return () => {
    disposed = true
    dispose?.()
  }
}

function tick(): void {
  if (refCount === 0 || !isPageVisible()) return
  const apply = (all: TerminalDescriptor[]) => {
    if (refCount === 0) return
    useAgentPaneStore.setState((state) => ({
      rows: buildAgentPaneRows(all, state.rows, Date.now()),
    }))
  }
  if (retryTimer != null) window.clearTimeout(retryTimer)
  retryTimer = null
  fetchTerminalInventory(apply)
    .then(apply)
    .catch(() => {
      // 保留上一轮结果；隐藏时不排，回到前台会重读。
      if (refCount === 0 || retryTimer != null) return
      retryTimer = window.setTimeout(tick, RETRY_MS)
    })
}

/** 事件唤醒：正在读的一轮可能早于这次变化，不能只并进去。 */
function wake(): void {
  rereadInventoryAfterChange(tick)
}

function onVisibility(): void {
  if (isPageVisible()) tick()
}

function acquire(): () => void {
  refCount += 1
  if (refCount === 1) {
    tick()
    const stopLocal = subscribeAsyncEvent(AGENT_CHANGED_EVENT, wake)
    const stopInventory = subscribeAsyncEvent(
      TERMINAL_INVENTORY_CHANGED_EVENT,
      wake
    )
    const stopNode = subscribeAsyncEvent(DEVICE_NODE_EVENT, wake)
    const stopDeviceLines = watchDeviceLines(wake)
    const stopMissed = onHostEventsMissed(wake)
    // 清单含各设备的终端：设备上 hook 报告变化、终端增删与设备上线同样唤醒（事件不带路径，不按项目过滤）。
    const stopDevices = [
      AGENT_CHANGED_EVENT,
      TERMINAL_INVENTORY_CHANGED_EVENT,
    ].map((event) => subscribeDevices(event, wake, false))
    stopListening = () => {
      stopLocal()
      stopInventory()
      stopNode()
      stopDeviceLines()
      stopMissed()
      for (const stop of stopDevices) stop()
    }
    document.addEventListener("visibilitychange", onVisibility)
  }
  return () => {
    refCount -= 1
    if (refCount !== 0) return
    if (retryTimer != null) window.clearTimeout(retryTimer)
    retryTimer = null
    stopListening?.()
    stopListening = null
    document.removeEventListener("visibilitychange", onVisibility)
  }
}

/** 立即再读一次（顶栏刷新、打断后）。 */
export function refreshAgentPanes(): void {
  tick()
}

/** 订阅全部 pane 行；挂载且 `enabled` 时参与共享轮询（侧栏隐藏时传 false）。 */
export function useAllAgentPanes(enabled = true): AgentPaneRow[] {
  useEffect(() => (enabled ? acquire() : undefined), [enabled])
  return useAgentPaneStore((state) => state.rows)
}

/** 只订阅满足 `match` 的 pane 行：行对象跨轮询复用，无关 pane 变化不触发重渲染。 */
export function useAgentPanesWhere(
  match: (row: AgentPaneRow) => boolean
): AgentPaneRow[] {
  useEffect(acquire, [])
  return useAgentPaneStore(useShallow((state) => state.rows.filter(match)))
}

/** 状态只有两种：`attention` = 刚完成或停下、用户还没看；`working` = 工作中。其余不显示。 */
/** 这些终端里有几个还没干完（工作中，或停下等用户处理）：批量结束前据此确认。 */
export function busyTerminalCount(
  rows: readonly AgentPaneRow[],
  terminalIds: ReadonlySet<string>
): number {
  return rows.filter(
    (row) =>
      terminalIds.has(row.descriptor.terminalId) &&
      (row.state === "working" || row.state === "attention")
  ).length
}

export type PaneDot = "attention" | "working" | null

export function paneDot(row: AgentPaneRow, seen: SeenAttention): PaneDot {
  // 普通终端响铃不算
  if (!row.descriptor.agentId) return null
  if (row.state === "attention" || row.finished) {
    return seen[row.descriptor.terminalId] === row.since ? null : "attention"
  }
  return row.state === "working" ? "working" : null
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path
}

/**
 * pane 归到哪一行：前台进程当前目录（缺省启动目录）落在的最深已注册目录，
 * 所以开在 worktree 里的终端挂在该 worktree 行；都不包含时用会话归属的项目。
 * 只给项目终端换行显示，不按 cwd 给独立 / 归属未证明的终端补项目。
 */
export function paneFolderId(
  descriptor: TerminalDescriptor,
  folders: readonly { id: number; path: string }[]
): number | null {
  if (descriptor.folderId == null) return null
  const cwd = trimSlash(descriptor.cwd || descriptor.initialCwd)
  let best: { id: number; length: number } | null = null
  for (const folder of folders) {
    const root = trimSlash(folder.path)
    const inside =
      cwd === root || cwd.startsWith(root === "/" ? "/" : `${root}/`)
    if (inside && (best == null || root.length > best.length)) {
      best = { id: folder.id, length: root.length }
    }
  }
  return best?.id ?? descriptor.folderId
}

/**
 * 终端可见且窗口有焦点时，把该 pane 当前这一轮停下记为已读；
 * 窗口在后台时等重新获得焦点再记。
 */
export function useMarkAttentionSeen(
  terminalId: string,
  visible: boolean
): void {
  const since = useAgentPaneStore(
    (state) =>
      state.rows.find(
        (row) =>
          row.descriptor.terminalId === terminalId &&
          (row.state === "attention" || row.finished)
      )?.since ?? null
  )
  useEffect(() => {
    if (!visible || since == null) return
    const mark = () => {
      if (!document.hasFocus()) return
      useAgentPaneStore.setState((state) =>
        state.seen[terminalId] === since
          ? state
          : { seen: { ...state.seen, [terminalId]: since } }
      )
    }
    mark()
    window.addEventListener("focus", mark)
    return () => window.removeEventListener("focus", mark)
  }, [terminalId, visible, since])
}
