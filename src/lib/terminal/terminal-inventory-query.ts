"use client"

import { useSyncExternalStore } from "react"
import { listTerminalSessions } from "@/lib/api"
import { subscribe } from "@/lib/platform"
import { useDeviceSnapshotStore, type NodeOverview } from "@/lib/devices"
import {
  adoptNodeTerminals,
  listDeviceTerminals,
  subscribeDevices,
} from "@/lib/transport/device"
import type { TerminalDescriptor } from "@/lib/types"

const EMPTY_TERMINAL_INVENTORY: TerminalDescriptor[] = []
const TERMINAL_INVENTORY_CHANGED_EVENT = "terminal://inventory-changed"

export type TerminalInventoryStatus = "idle" | "loading" | "ready" | "error"

export interface TerminalInventoryQueryState {
  descriptors: TerminalDescriptor[]
  status: TerminalInventoryStatus
  hasSuccessfulSnapshot: boolean
  error: string | null
  /** 清单作准的对方设备（升序）：不在其中的设备，清单里没有它的终端不代表已关闭。本机总作准。 */
  authoritativeDevices: readonly number[]
}

const NO_DEVICES: readonly number[] = []

const EMPTY_TERMINAL_INVENTORY_STATE: TerminalInventoryQueryState = {
  descriptors: EMPTY_TERMINAL_INVENTORY,
  status: "idle",
  hasSuccessfulSnapshot: false,
  error: null,
  authoritativeDevices: NO_DEVICES,
}

let queryState: TerminalInventoryQueryState = EMPTY_TERMINAL_INVENTORY_STATE

/**
 * Shared terminal inventory snapshot for UI projections.
 *
 * Explicit consumers (TabProvider startup, window focus, manager visible,
 * create/terminate/remove, transport reconnect, manual refresh) call
 * `refreshTerminalInventory()` at defined boundaries. There is no periodic
 * poll — terminald is the single runtime truth and is queried on demand.
 * Terminal bytes, PTY state and lifecycle commands remain outside this
 * projection store.
 */
let snapshot: TerminalDescriptor[] = EMPTY_TERMINAL_INVENTORY
const listeners = new Set<() => void>()
let snapshotGeneration = 0

interface InventoryRead {
  descriptors: TerminalDescriptor[]
  authoritativeDevices: readonly number[]
}

/** Coalesce overlapping low-level API calls, without persistent stale caching. */
let inFlight: Promise<InventoryRead> | null = null

function sameDescriptor(
  left: TerminalDescriptor,
  right: TerminalDescriptor
): boolean {
  return (
    left.terminalId === right.terminalId &&
    left.backendInstanceId === right.backendInstanceId &&
    left.folderId === right.folderId &&
    left.title === right.title &&
    left.initialCwd === right.initialCwd &&
    left.shell === right.shell &&
    left.status === right.status &&
    left.processId === right.processId &&
    left.createdAt === right.createdAt &&
    left.exitedAt === right.exitedAt
  )
}

function sameInventory(
  left: TerminalDescriptor[],
  right: TerminalDescriptor[]
): boolean {
  return (
    left.length === right.length &&
    left.every((descriptor, index) => sameDescriptor(descriptor, right[index]))
  )
}

function notify(): void {
  for (const listener of [...listeners]) listener()
}

function publishState(
  next: Omit<
    TerminalInventoryQueryState,
    "descriptors" | "authoritativeDevices"
  > &
    Partial<InventoryRead>
): void {
  const descriptors = next.descriptors ?? snapshot
  const stableDescriptors = sameInventory(snapshot, descriptors)
    ? snapshot
    : descriptors
  const devices = next.authoritativeDevices ?? queryState.authoritativeDevices
  const stableDevices =
    devices.join() === queryState.authoritativeDevices.join()
      ? queryState.authoritativeDevices
      : devices
  const changed =
    stableDescriptors !== snapshot ||
    stableDevices !== queryState.authoritativeDevices ||
    queryState.status !== next.status ||
    queryState.hasSuccessfulSnapshot !== next.hasSuccessfulSnapshot ||
    queryState.error !== next.error
  if (!changed) return
  snapshot = stableDescriptors
  queryState = {
    descriptors: stableDescriptors,
    status: next.status,
    hasSuccessfulSnapshot: next.hasSuccessfulSnapshot,
    error: next.error,
    authoritativeDevices: stableDevices,
  }
  notify()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function getTerminalInventorySnapshot(): TerminalDescriptor[] {
  return snapshot
}

export function getTerminalInventoryQueryState(): TerminalInventoryQueryState {
  return queryState
}

export function subscribeTerminalInventory(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const subscribeWithoutPolling = () => () => {}

/**
 * React projection of the shared terminal inventory. Disabled consumers get a
 * stable empty array and do not keep the fallback poll alive.
 */
export function useTerminalInventorySnapshot(
  enabled: boolean
): TerminalDescriptor[] {
  const current = useSyncExternalStore(
    enabled ? subscribeTerminalInventory : subscribeWithoutPolling,
    getTerminalInventorySnapshot,
    getTerminalInventorySnapshot
  )
  return enabled ? current : EMPTY_TERMINAL_INVENTORY
}

export function useTerminalInventoryQueryState(
  enabled: boolean
): TerminalInventoryQueryState {
  const current = useSyncExternalStore(
    enabled ? subscribeTerminalInventory : subscribeWithoutPolling,
    getTerminalInventoryQueryState,
    getTerminalInventoryQueryState
  )
  return enabled ? current : EMPTY_TERMINAL_INVENTORY_STATE
}

/** 设备在线：以设备快照（`DevicesProvider` 写入）为准。 */
function deviceOnline(deviceId: number): boolean {
  const { devices, statusOf } = useDeviceSnapshotStore.getState()
  const device = devices.find((item) => item.id === deviceId)
  return device != null && statusOf(device).state === "online"
}

let nodeFeed = false
let inventoryChangedFeed = false

/**
 * termd 清单变化推送（本机生命周期、各设备转发）：任何入口关闭 / 新建、进程退出都即时重读，
 * 不靠各关闭入口各自刷新。正在读的那一轮可能早于这次变化：读完再读一轮。
 */
function ensureInventoryChangedFeed(): void {
  if (inventoryChangedFeed) return
  inventoryChangedFeed = true
  const refresh = () => {
    const run = () => void refreshTerminalInventory().catch(() => {})
    if (inFlight) void inFlight.then(run, run)
    else run()
  }
  void subscribe(TERMINAL_INVENTORY_CHANGED_EVENT, refresh).catch(() => {})
  subscribeDevices(TERMINAL_INVENTORY_CHANGED_EVENT, refresh, false)
}

/**
 * 节点概览（`device://node`，后端现取到才发）带 `terminals`（数组或 `null`）时更新各设备终端清单并重读合成清单。
 * 只认事件不认磁盘缓存：缓存的终端可能早已过时，不能拿来判定 tab 已关闭。
 * 设备上下线也重读：清单作不作准跟着变。
 */
function ensureNodeTerminalFeed(): void {
  ensureInventoryChangedFeed()
  if (nodeFeed) return
  nodeFeed = true
  let online = ""
  useDeviceSnapshotStore.subscribe(({ devices, statusOf }) => {
    const next = devices
      .filter((device) => statusOf(device).state === "online")
      .map((device) => device.id)
      .join()
    if (next === online) return
    online = next
    void refreshTerminalInventory().catch(() => {})
  })
  void subscribe<{ deviceId: number; overview?: NodeOverview }>(
    "device://node",
    ({ deviceId, overview }) => {
      // 字段缺失是旧版节点：清单只靠隧道现取，不动它。
      if (!overview || overview.terminals === undefined) return
      adoptNodeTerminals(deviceId, overview.terminals)
      void refreshTerminalInventory().catch(() => {})
    }
  ).catch(() => {
    nodeFeed = false
  })
}

/**
 * Coalesces concurrent inventory reads into a single in-flight request.
 * Additional callers receive the same Promise. Failures release the slot so
 * the next caller retries a fresh request.
 */
function readInventory(): Promise<InventoryRead> {
  if (inFlight) return inFlight
  ensureNodeTerminalFeed()

  // 本机终端 + 各设备终端清单（本机身份，`transport/device.ts`）：所有终端界面读同一份清单。
  // 对方设备拿不到时只影响它自己（不作准），本机清单失败才算整轮失败。
  const promise = Promise.all([
    listTerminalSessions(),
    listDeviceTerminals(deviceOnline).catch(() => ({
      descriptors: [] as TerminalDescriptor[],
      authoritative: [] as number[],
    })),
  ])
    .then(([local, devices]) => ({
      descriptors: [...local, ...devices.descriptors],
      authoritativeDevices: devices.authoritative,
    }))
    .finally(() => {
      // Identity-safe cleanup: a later request must not be clobbered by an older
      // Promise's finally callback.
      if (inFlight === promise) inFlight = null
    })

  inFlight = promise
  return promise
}

/** Low-level read of the combined inventory; does not cache or publish. */
export function fetchTerminalInventory(): Promise<TerminalDescriptor[]> {
  return readInventory().then((read) => read.descriptors)
}

/** Refresh the shared snapshot and return its stable published array. */
export async function refreshTerminalInventory(): Promise<
  TerminalDescriptor[]
> {
  const generation = snapshotGeneration
  // Avoid churning the query state when a refresh is already in flight —
  // coalesced callers share the same Promise and should not re-publish
  // loading→ready for the same request.
  if (!inFlight) {
    publishState({
      status: "loading",
      hasSuccessfulSnapshot: queryState.hasSuccessfulSnapshot,
      error: null,
    })
  }
  try {
    const read = await readInventory()
    if (generation !== snapshotGeneration) return snapshot
    publishState({
      ...read,
      status: "ready",
      hasSuccessfulSnapshot: true,
      error: null,
    })
    return snapshot
  } catch (error) {
    if (generation === snapshotGeneration) {
      publishState({
        status: "error",
        hasSuccessfulSnapshot: queryState.hasSuccessfulSnapshot,
        error: errorMessage(error),
      })
    }
    throw error
  }
}

/**
 * Test-only reset. It also advances the generation so a request started by a
 * previous test cannot publish into the next test's snapshot.
 */
export function _resetTerminalInventoryQuery(): void {
  snapshotGeneration += 1
  listeners.clear()
  snapshot = EMPTY_TERMINAL_INVENTORY
  queryState = EMPTY_TERMINAL_INVENTORY_STATE
  inFlight = null
}
