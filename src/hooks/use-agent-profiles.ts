"use client"

import { useCallback, useEffect } from "react"
import { create } from "zustand"
import { onDataChanged, PLUGINS_TOPIC } from "@/lib/data-watch"
import { normalizeAbsPath } from "@/lib/files/file-open-target"
import type { AgentProfileSummary } from "@/lib/transport/launchbar"
import type { AgentType } from "@/lib/types"
import { launchbar } from "@/lib/transport/launchbar"
import {
  deviceLineState,
  deviceOf,
  watchDeviceLines,
} from "@/lib/transport/device"
import {
  WORKSPACE_FILE_SAVED_EVENT,
  type WorkspaceFileSavedDetail,
} from "@/lib/workspace/workspace-file-events"

/** 一台设备 `tools/` 里的 Agent（`launchbar list_agents`）。 */
export interface DeviceAgentProfiles {
  /** 所有可投影为 Agent 的 tools 目录（按名字排序）。 */
  agents: AgentProfileSummary[]
  /** tools 根目录（项目 Agent 页「打开目录」用）。 */
  directory: string | null
  fresh: boolean
  loading: boolean
  error: string | null
}

export interface UseAgentProfilesResult extends DeviceAgentProfiles {
  refresh: () => Promise<void>
}

interface AgentProfilesStore {
  /**
   * 设备 id → 那台设备的 Agent（本机为 0）。每份只从那台设备的 `tools/` 读来；
   * 用到时读一次，窗口回到前台、插件从 Hub 同步后、tool.json / launchbar.json 保存、设备重新连上时重读。
   */
  byDevice: Record<number, DeviceAgentProfiles>
  reload: (device: number) => Promise<void>
}

const EMPTY_PROFILES: DeviceAgentProfiles = {
  agents: [],
  directory: null,
  fresh: false,
  loading: true,
  error: null,
}

/** 每台设备最近发出 / 最近成功的请求序号：只认最新一次的结果。 */
const latestRequestId = new Map<number, number>()
const latestSuccessId = new Map<number, number>()
let refCount = 0
let disposers: Array<() => void> = []

/** 全局 profile store（导出供 AgentIcon 等非 hook 场景同步读取/订阅）。 */
export const useAgentProfilesStore = create<AgentProfilesStore>((set) => ({
  byDevice: {},
  reload: async (device) => {
    const requestId = (latestRequestId.get(device) ?? 0) + 1
    latestRequestId.set(device, requestId)
    const update = (patch: Partial<DeviceAgentProfiles>) =>
      set((state) => ({
        byDevice: {
          ...state.byDevice,
          [device]: {
            ...(state.byDevice[device] ?? EMPTY_PROFILES),
            ...patch,
          },
        },
      }))
    update({ loading: true })
    try {
      const response = await launchbar({ type: "list_agents" }, device)
      if (requestId <= (latestSuccessId.get(device) ?? 0)) return
      latestSuccessId.set(device, requestId)
      if (response.type !== "agents") {
        throw new Error("unexpected launchbar response")
      }
      update({
        agents: response.agents,
        directory: response.directory,
        fresh: true,
        loading: false,
        error: null,
      })
    } catch (error) {
      if (requestId > (latestSuccessId.get(device) ?? 0)) {
        update({ loading: false, error: errorMessage(error) })
      }
    }
  },
}))

/** 这台设备的 Agent；还没读到时为空列表（`loading`）。 */
export function profilesOn(
  state: AgentProfilesStore,
  device: number
): DeviceAgentProfiles {
  return state.byDevice[device] ?? EMPTY_PROFILES
}

/**
 * 按工具 id 或 projectType 找 Agent（终端记的是工具 id，tab / 对话记的是 projectType）。
 * 先认工具 id：某个工具的 id 恰好是另一个工具的 projectType 时不认错。
 */
export function findAgentProfile(
  agents: readonly AgentProfileSummary[],
  key: string | null | undefined
): AgentProfileSummary | undefined {
  if (!key) return undefined
  return (
    agents.find((agent) => agent.id === key) ??
    agents.find((agent) => agent.projectType === key)
  )
}

/** 非 hook 场景（store 投影、事件回调）按设备同步查 Agent；还没读到时为 undefined。 */
export function agentProfileOn(
  device: number,
  key: string | null | undefined
): AgentProfileSummary | undefined {
  return findAgentProfile(
    profilesOn(useAgentProfilesStore.getState(), device).agents,
    key
  )
}

/**
 * 终端 Agent 的 tool id → tab / 会话用的 AgentType：与启动栏一致取那台设备上 profile 的
 * `projectType`，未声明（或 profile 尚未加载）时就是 id。
 */
export function agentTypeForTool(
  agentId: string | null | undefined,
  device: number
): AgentType | null {
  if (!agentId) return null
  const profile = profilesOn(
    useAgentProfilesStore.getState(),
    device
  ).agents.find((agent) => agent.id === agentId)
  return (profile?.projectType ?? agentId) as AgentType
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return typeof error === "string" ? error : "Unable to read agent profiles"
}

/**
 * 读过的设备都重读（本机总在内）。已删除的设备（没有连线会话）丢掉它那份，不重读——
 * 对它发调用会重新建起到它的连线。
 */
function reloadAll(): void {
  const { byDevice, reload } = useAgentProfilesStore.getState()
  const gone = Object.keys(byDevice)
    .map(Number)
    .filter((device) => device !== 0 && deviceLineState(device) == null)
  if (gone.length > 0)
    useAgentProfilesStore.setState((state) => {
      const next = { ...state.byDevice }
      for (const device of gone) delete next[device]
      return { byDevice: next }
    })
  for (const device of new Set([0, ...Object.keys(byDevice).map(Number)]))
    if (!gone.includes(device)) void reload(device)
}

function startSharedSubscription(): void {
  const onFocus = () => {
    if (refCount > 0) reloadAll()
  }
  window.addEventListener("focus", onFocus)
  disposers.push(() => window.removeEventListener("focus", onFocus))
  const handleFileSaved = (event: Event) => {
    const path = normalizeAbsPath(
      (event as CustomEvent<WorkspaceFileSavedDetail>).detail.path
    )
    // Agent 档案（tool.json）或启动栏声明（launchbar.json）保存后重读它所在的设备。
    if (path.endsWith("tool.json") || path.endsWith("launchbar.json"))
      void useAgentProfilesStore.getState().reload(deviceOf(path))
  }
  window.addEventListener(WORKSPACE_FILE_SAVED_EVENT, handleFileSaved)
  disposers.push(() =>
    window.removeEventListener(WORKSPACE_FILE_SAVED_EVENT, handleFileSaved)
  )
  disposers.push(
    onDataChanged(
      PLUGINS_TOPIC,
      () => void useAgentProfilesStore.getState().reload(0)
    )
  )
  // 设备重新连上：断线期间那台的工具可能变了，也可能上次就没读到。
  const open = new Map<number, boolean>()
  disposers.push(
    watchDeviceLines(() => {
      const { byDevice, reload } = useAgentProfilesStore.getState()
      for (const device of Object.keys(byDevice).map(Number)) {
        if (device === 0) continue
        const now = deviceLineState(device)?.open ?? false
        if (now && open.get(device) === false) void reload(device)
        open.set(device, now)
      }
    })
  )
}

function acquireSharedSubscription(): () => void {
  refCount += 1
  if (refCount === 1) startSharedSubscription()
  return () => {
    refCount -= 1
    if (refCount !== 0) return
    for (const dispose of disposers) dispose()
    disposers = []
    for (const [device, id] of latestRequestId) latestSuccessId.set(device, id)
    useAgentProfilesStore.setState({ byDevice: {} })
  }
}

/** 订阅这台设备的 Agent：参与共享刷新，还没读过就读一次。 */
function useDeviceProfilesSubscription(device: number): void {
  useEffect(acquireSharedSubscription, [])
  useEffect(() => {
    const { byDevice, reload } = useAgentProfilesStore.getState()
    if (!byDevice[device]) void reload(device)
  }, [device])
}

/**
 * 这台设备 `tools/` 里的 Agent（本机为 0；对方项目用 `deviceOf(folderId)`）。
 * 必须给设备：会话、项目在哪台设备上，它的 Agent 就从哪台读。
 */
export function useAgentProfiles(device: number): UseAgentProfilesResult {
  useDeviceProfilesSubscription(device)
  const profiles = useAgentProfilesStore((state) => profilesOn(state, device))
  const reload = useAgentProfilesStore((state) => state.reload)
  const refresh = useCallback(() => reload(device), [reload, device])
  return { ...profiles, refresh }
}

/** 这台设备上按工具 id 或 projectType 找到的 Agent；还没读到 / 没装时为 undefined。 */
export function useAgentProfile(
  device: number,
  key: string | null | undefined
): AgentProfileSummary | undefined {
  useDeviceProfilesSubscription(device)
  return useAgentProfilesStore((state) =>
    findAgentProfile(profilesOn(state, device).agents, key)
  )
}
