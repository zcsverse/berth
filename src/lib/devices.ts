/**
 * 设备：可通过 SSH 连接的其他机器（runtime bridge `device.*`，后端 `src-tauri/core/berth-core/src/devices.rs`）。
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { create } from "zustand"
import { runtimeBridgeOperation } from "@/lib/runtime-bridge"
import { subscribe } from "@/lib/platform"
import {
  boundedDeviceReplica,
  replicaScopeFromDeviceId,
} from "@/lib/replica/bounded-device-replica"
import { forgetDevice } from "@/lib/transport/device"
import { useDeviceMetricsStore } from "@/stores/device-metrics-store"
import type { FolderDetail } from "@/lib/types"

export interface Device {
  id: number
  name: string
  /** 传给 ssh 的目标：`user@host`、域名或 `~/.ssh/config` 的 Host 别名。 */
  target: string
  /** 设备在本机的目录：从设备打开的 SSH 终端以它为起始目录，据此归到设备下。 */
  localDir: string
  /** 节点设备（对方装了 berth）：经节点连接操作对方；没装为 `null`（只能开 SSH 终端）。 */
  node?: DeviceNode | null
  /** 挑到侧栏显示的对方项目（主成员在对方的路径）；没挑过的不进侧栏。 */
  shown: string[]
  /** 已保存的探针配置（未配置时为 `null` 或缺省）。 */
  probeConfig?: DeviceProbeConfig | null
}

/** 周期流量统计口径。 */
export type TrafficMode = "both" | "tx" | "rx" | "max"

/** 价格计费周期。 */
export type PricePeriod = "month" | "year" | "quarter" | "onetime"

/** 设备资产元数据。 */
export interface DeviceProbeMeta {
  /** 国家/地区二位码（如 `US`/`HK`/`JP`/`CN`/`SG`/`DE`）。 */
  region?: string
  /** 备注条。 */
  note?: string
  /** 价格数值。 */
  priceAmount?: number
  /** 币种（如 `USD`/`CNY`/`EUR`）。 */
  priceCurrency?: string
  /** 计费周期。 */
  pricePeriod?: PricePeriod
  /** 到期日期（ISO `YYYY-MM-DD`）。 */
  expiresAt?: string
}

/** 月流量配额配置。 */
export interface TrafficQuotaConfig {
  /** 周期流量上限（字节）。 */
  limitBytes: number
  /** 每月重置日（1..=28）。 */
  resetDay?: number
  /** 统计口径（默认 `both`）。 */
  mode?: TrafficMode
}

/** 单个 TCPing 探测目标。 */
export interface ProbeMonitorTarget {
  id: string
  name: string
  host: string
  port: number
  intervalSecs?: number
}

/** 单台设备的探针配置（持久化于 `devices/<id|local>/probe.json`）。 */
export interface DeviceProbeConfig {
  meta?: DeviceProbeMeta
  traffic?: TrafficQuotaConfig
  monitors?: ProbeMonitorTarget[]
  isWatcher?: boolean
}

/** 周期流量快照。 */
export interface TrafficCycleSnapshot {
  cycleStart: string
  cycleRx: number
  cycleTx: number
  usedBytes: number
  limitBytes: number
  remainingBytes: number
  daysUntilReset: number
  resetDay: number
  mode: TrafficMode
}

/** 单次 TCPing 探测样本。 */
export interface ProbeSample {
  at: number
  rttMs: number | null
}

/** 单个目标的探测历史快照。 */
export interface MonitorProbeSnapshot {
  id: string
  name: string
  host: string
  port: number
  latestRttMs: number | null
  lossPercent: number
  samples: ProbeSample[]
}

/** 节点探针综合快照。 */
export interface ProbeSnapshot {
  at: number
  traffic?: TrafficCycleSnapshot | null
  monitors: MonitorProbeSnapshot[]
  /** 远端节点版本过旧不支持探针快照时为 true。 */
  unsupported?: boolean
}

/** 单个探测目标的 24h 完整历史与统计摘要。 */
export interface MonitorHistorySnapshot {
  id: string
  name: string
  host: string
  port: number
  avgRttMs?: number | null
  minRttMs?: number | null
  maxRttMs?: number | null
  lossPercent: number
  sampleCount: number
  samples: ProbeSample[]
}

/** 节点探针长周期（默认 24h）延迟历史快照。 */
export interface ProbeHistorySnapshot {
  at: number
  hours: number
  monitors: MonitorHistorySnapshot[]
  unsupported?: boolean
}

export type NodeErrorReason =
  | "ssh_auth_failed"
  | "network_unreachable"
  | "port_blocked"
  | "unresponsive"
  | "berth_not_installed"
  | "version_mismatch"
  | "host_not_running"
  | "unknown"

export type NodeTransportKind = "ssh" | "quic" | "mesh"
export type MeshPath = "direct" | "relay"

/** 一条节点连接的状态（`berth_node::client::Status`）。 */
export type NodeChannelStatus =
  | { state: "connecting"; attempt: number }
  | {
      state: "online"
      rtt_ms?: number
      transport?: NodeTransportKind
      mesh_path?: MeshPath
    }
  | {
      state: "degraded"
      rtt_ms: number
      transport?: NodeTransportKind
      mesh_path?: MeshPath
    }
  | {
      state: "offline"
      error: string
      reason_code?: NodeErrorReason
      attempt: number
      retry_in_ms: number
    }
  | { state: "failed"; error: string; reason_code?: NodeErrorReason }

export interface DeviceNode {
  /** 对方 berth 的路径。 */
  berth: string
  /** 节点连接的状态；还没建立连接时为 `null`。 */
  status: NodeChannelStatus | null
}

/** 对方打开的一个项目：与本机侧栏同一份 `FolderDetail`（层级、别名、分支、排序）。 */
export type NodeProject = FolderDetail

/** 设备概览（`berth node` 的 `device` 视图，`berth-cli` node/views.rs）。 */
export interface NodeOverview {
  host: string
  os: string
  arch?: string
  /** 对方 Berth 版本；旧版不报 */
  version?: string
  /** 对方 GUI 的设备 socket；GUI 没在运行为 null，旧版不报（字段缺失） */
  window?: string | null
  /** GUI 没在运行但能起无界面宿主 */
  hostable?: boolean
  /** 远端活跃终端数 */
  activeTerminals?: number
  projects: NodeProject[]
  /**
   * 对方的终端（对方本机的值）：数组（可为空）作准；`null` 为这次没取到，不作准；
   * 旧版不报（字段缺失），退回隧道现取
   */
  terminals?: NodeTerminal[] | null
}

/** 节点概览里的一个终端：id 与项目 id 是对方本机的，本机身份见 `transport/device.ts`。 */
export interface NodeTerminal {
  terminalId: string
  folderId: number | null
  ownership: "project" | "legacy_unresolved" | "independent"
  title: string
  initialCwd: string | null
  cwd: string | null
  agentId: string | null
  status: "running" | "exited"
  /** 与对方 `terminal_list_sessions` 同值；旧节点不带。 */
  backendInstanceId?: string
  /** pane 的 shell；旧节点不带，termd 没报时为 null。 */
  shell?: string | null
}

export interface DeviceCheck {
  ok: boolean
  /** 连不上时 ssh 的最后一行错误，或 `device.*` 错误码。 */
  message: string | null
  reasonCode?: NodeErrorReason | null
  node?: DeviceNode | null
}

/** 中心区多机设备面板当前选中的设备；从空间栏打开面板时写入。 */
export const useDevicesPanelStore = create<{ selected: number | null }>()(
  () => ({
    selected: null,
  })
)

/** 设备在线状态。 */
export interface DeviceState {
  state: "checking" | "online" | "offline"
  /** 连不上时 ssh 的错误或 `device.*` 错误码 */
  message: string | null
  keyMissing: boolean
  /** 当前传输通道（`ssh` / `quic` / `mesh`） */
  transport?: NodeTransportKind | null
  meshPath?: MeshPath
  /** 是否高延迟降级 */
  degraded?: boolean
  /** 精确断连根因码 */
  reasonCode?: NodeErrorReason | null
}

/**
 * 设备列表与在线状态的唯一来源：`DevicesProvider`（`components/devices/devices.tsx`）探测后写入，
 * 空间栏项目列表与多机设备面板共用这一份状态。
 */
export const useDeviceSnapshotStore = create<{
  /** 本机（项目列表与设备面板把它当一台设备显示）；读到前为 null */
  local: LocalDevice | null
  devices: Device[]
  statusOf: (device: Device) => DeviceState
  /** 各设备最近一次心跳的往返时延（毫秒）；与 statusOf 分开，心跳不惊动只看在线状态的订阅方 */
  rtt: Record<number, number | null>
  /** 重新检测并返回结果（状态同时写进 store）。 */
  recheck: (device: Device) => Promise<DeviceCheck>
  reload: () => void
  /** 本机是否组网管理端；未入网、旧 Hub 或权限未知时为 null，只显示只读入口 */
  meshController: boolean | null
}>()(() => ({
  local: null,
  devices: [],
  rtt: {},
  meshController: null,
  statusOf: () => ({ state: "checking", message: null, keyMissing: false }),
  recheck: async () => ({ ok: false, message: null }),
  reload: () => {},
}))

/** 设备增删、装上 Berth 等变化：重读设备列表。 */
export function notifyDevicesChanged() {
  useDeviceSnapshotStore.getState().reload()
}

async function call<T>(method: string, params?: Record<string, unknown>) {
  const response = await runtimeBridgeOperation<T>({ method, params })
  if (!response.ok) throw new Error(response.error.message)
  return response.result
}

export const listDevices = () => call<Device[]>("device.list")
/** 本机的主机名与系统。 */
export interface LocalDevice {
  host: string
  os: string
  arch: string
  probeConfig?: DeviceProbeConfig | null
  /** 本机组网身份；从未建过身份时为空。 */
  nodeId?: string | null
  /** 本机资料目录（知识库原件所在）。 */
  knowledgeFiles?: string
}
export const localDevice = () => call<LocalDevice>("device.local")
/** 读取设备探针配置（本机传 0）。 */
export const getDeviceProbeConfig = (deviceId: number) =>
  call<DeviceProbeConfig | null>("device.probeConfigGet", { deviceId })
/** 保存设备探针配置并自动同步给在线节点（本机传 0）。 */
export const setDeviceProbeConfig = (
  deviceId: number,
  config: DeviceProbeConfig
) => call<DeviceProbeConfig>("device.probeConfigSet", { deviceId, config })
/** 拉取设备探针快照（周期流量 + TCPing 环形历史；老版本节点优雅降级返回空快照）。 */
export const fetchDeviceProbeSnapshot = (deviceId: number) =>
  call<ProbeSnapshot>("device.probeSnapshot", { deviceId })
/** 拉取设备长周期（默认 24h）延迟历史与统计摘要；老版本节点优雅降级返回空。 */
export const fetchDeviceProbeHistory = (deviceId: number, hours = 24) =>
  call<ProbeHistorySnapshot>("device.probeHistory", { deviceId, hours })
/** 读取全局探测目标模板列表。 */
export const getProbeTemplates = () =>
  call<{ monitors: ProbeMonitorTarget[] }>("device.probeTemplatesGet")
/** 保存全局探测目标模板列表。 */
export const setProbeTemplates = (monitors: ProbeMonitorTarget[]) =>
  call<{ monitors: ProbeMonitorTarget[] }>("device.probeTemplatesSet", {
    monitors,
  })
/** 将探测目标模板批量应用到全部设备（支持 merge / replace 与可选本机）。 */
export const applyProbeTemplate = (
  monitors: ProbeMonitorTarget[],
  mode: "replace" | "merge" = "merge",
  includeLocal = true
) =>
  call<{ updated: number }>("device.probeApplyTemplate", {
    monitors,
    mode,
    includeLocal,
  })
/** 测连接；带 `deviceId` 时顺带重新探测对方的 berth（`node` 非空即节点设备）。 */
export const checkDevice = (target: string, deviceId?: number) =>
  call<DeviceCheck>("device.check", { target, deviceId })
/** 先测连接，连得上才保存；传入 `password` 时用一次性密码自动配置公钥免密（不落盘密码）。 */
export const addDevice = (name: string, target: string, password?: string) =>
  call<Device>("device.add", {
    name,
    target,
    ...(password ? { password } : {}),
  })
/** 对方项目「显示在侧栏」开关；返回新的选择。 */
export const showDeviceProject = (
  deviceId: number,
  path: string,
  shown: boolean
) => call<string[]>("device.show", { deviceId, path, shown })
export const removeDevice = async (id: number) => {
  await call<null>("device.remove", { id })
  forgetDevice(id)
  boundedDeviceReplica.clearDevice(replicaScopeFromDeviceId(id))
  useDeviceMetricsStore.getState().remove(id)
}
/** `~/.ssh/config` 里尚未添加的 Host 别名。 */
export const deviceCandidates = () => call<string[]>("device.candidates")
/** 本机公钥路径；没有就生成一把。 */
export const ensureSshKey = () =>
  call<{ publicKey: string }>("device.ensureKey")
/** 节点设备的概览：先回磁盘缓存（可能为 `null`），最新的经 `device://node` 事件到达。 */
export const deviceNode = (deviceId: number) =>
  call<{ status: DeviceNode["status"]; overview: NodeOverview | null }>(
    "device.node",
    { deviceId }
  )
/** 到对方 GUI 的本机回环端口（`devices/workspace.rs`）；对方 GUI 未运行时失败。 */
export const deviceConnect = (deviceId: number) =>
  call<{ port: number }>("device.connect", { deviceId })
/** 立即重置退避并重连设备（不传 deviceId 则重连全部）。 */
export const reconnectDevice = (deviceId?: number) =>
  call<null>("device.reconnect", deviceId != null ? { deviceId } : {})
/** 平滑重启远端 `berth serve`（不动 `berth-termd`）。 */
export const restartDeviceServe = (deviceId: number) =>
  call<{ ok: boolean; output: string }>("device.restartServe", { deviceId })
/** 拉取远端最近 N 行服务日志（默认 200 行）。 */
export const fetchDeviceLogs = (deviceId: number, lines = 200) =>
  call<{ logs: string }>("device.logs", { deviceId, lines })
/** 触发远端 `berth self-update` 平滑升级（不杀 `berth-termd`）。 */
export const selfUpdateDevice = (deviceId: number, version?: string) =>
  call<{ ok: boolean; output: string }>("device.selfUpdate", {
    deviceId,
    ...(version ? { version } : {}),
  })
/** 经 SSH 一键安装远端 `berth` 并拉起常驻服务。 */
export const installDeviceBerth = (deviceId: number) =>
  call<{ ok: boolean; output: string; node?: DeviceNode | null }>(
    "device.installBerth",
    { deviceId }
  )
/** 导出清单中的单台设备条目（仅名称、SSH target 与可选探针配置）。 */
export interface DeviceInventoryItem {
  name: string
  target: string
  probeConfig?: DeviceProbeConfig
}

/** 导出非敏感设备清单（仅名称、SSH target 与可选探针配置，不含密钥或凭据）。 */
export interface DeviceInventoryFile {
  version: number
  devices: DeviceInventoryItem[]
  localProbeConfig?: DeviceProbeConfig
  probeTemplates?: ProbeMonitorTarget[]
}
export const exportDeviceInventory = () =>
  call<DeviceInventoryFile>("device.export")
/** 导入设备清单（按 target 去重，已存在设备补齐探针配置；支持本机探针配置与全局模板）。 */
export const importDeviceInventory = (
  devices: DeviceInventoryItem[],
  localProbeConfig?: DeviceProbeConfig,
  probeTemplates?: ProbeMonitorTarget[]
) =>
  call<{ added: number; skipped: number; probeUpdated?: number }>(
    "device.import",
    {
      devices,
      ...(localProbeConfig ? { localProbeConfig } : {}),
      ...(probeTemplates && probeTemplates.length > 0
        ? { probeTemplates }
        : {}),
    }
  )

/** 守望节点星型组网中的单台同网设备信息。 */
export interface MeshPeerInfo {
  node_id: string
  name: string
  os: string
  arch: string
  version: string
  online: boolean
  last_seen: number
  relay_url: string
  /** 管理端：只有它能操作同网其他设备；旧版守望节点不报 */
  controller?: boolean
}

/** 本机星型组网状态。 */
export interface MeshStatus {
  joined: boolean
  nodeId: string | null
  deviceName: string | null
  hubUrl: string | null
  relayUrl: string | null
  hubError?: string
  /** 本机是否管理端；未入网、连不上守望节点或守望节点是旧版时为空 */
  controller?: boolean | null
  peers: MeshPeerInfo[]
}

/** 入网返回结果。 */
export interface MeshJoinResult {
  joined: true
  nodeId: string
  deviceName: string
  hubUrl: string
  relayUrl: string
  added: number
  updated: number
  peers: MeshPeerInfo[]
}

/** 同步同网设备结果。 */
export interface MeshSyncResult {
  added: number
  updated: number
  peers: MeshPeerInfo[]
}

// 权限只来自最近一次状态查询。入退网和较新的查询使迟到的授权响应失效。
let meshStatusRevision = 0

function invalidateMeshController() {
  meshStatusRevision++
  useDeviceSnapshotStore.setState({ meshController: null })
}

/** 查询本机守望节点组网状态与同网设备。 */
export async function meshStatus(): Promise<MeshStatus> {
  const revision = ++meshStatusRevision
  let controller: boolean | null = null
  try {
    const status = await call<MeshStatus>("device.meshStatus")
    if (status.joined && !status.hubError)
      controller = status.controller ?? null
    return status
  } finally {
    if (revision === meshStatusRevision) {
      useDeviceSnapshotStore.setState({ meshController: controller })
    }
  }
}

/** 凭入网令牌加入守望节点组网并自动同步同网设备。 */
export const meshJoin = (hubUrl: string, token: string, name?: string) =>
  call<MeshJoinResult>("device.meshJoin", {
    hubUrl,
    token,
    ...(name?.trim() ? { name: name.trim() } : {}),
  }).finally(invalidateMeshController)

/**
 * 退出当前组网并断开 mesh:// 连接；退网前知识与待办写回本机库。
 * 有正文未同步到本机时不退网，返回缺失条数，确认后带 `force` 再调。
 */
export const meshLeave = (force = false) =>
  call<{ joined: false } | { joined: true; missing: number }>(
    "device.meshLeave",
    force ? { force } : undefined
  ).finally(invalidateMeshController)

/** 手动触发一次心跳并同步同网设备到设备列表。 */
export const meshSync = () => call<MeshSyncResult>("device.meshSync")
/** 节点协议的请求（`berth_node::api::Request`），只列前端用到的：浏览对方目录、在对方添加项目。 */
export type NodeRequest =
  | { op: "project_add"; path: string }
  | { op: "dirs"; path?: string | null }

/** 节点报的错：`kind` 为 `not_found` / `conflict` / `forbidden` / `invalid` / `unavailable` / `timeout` / `closed` 等。 */
export interface NodeError {
  kind: string
  message: string
}

/** 回复：`body` 是原始字节（base64），没有为 `null`。 */
export type NodeReply<T> =
  | { result: T; body: string | null }
  | { error: NodeError }

/**
 * 经数据通道转发一个节点请求；只读请求后端写磁盘缓存。
 * `cached: true` 只读缓存（0 次往返），没有缓存为 `null`。
 */
export function deviceRequest<T>(
  deviceId: number,
  request: NodeRequest,
  options: { body?: string; cached: true }
): Promise<NodeReply<T> | null>
export function deviceRequest<T>(
  deviceId: number,
  request: NodeRequest,
  options?: { body?: string; cached?: false }
): Promise<NodeReply<T>>
export function deviceRequest<T>(
  deviceId: number,
  request: NodeRequest,
  options: { body?: string; cached?: boolean } = {}
) {
  return call<NodeReply<T> | null>("device.request", {
    deviceId,
    request,
    ...options,
  })
}

/** 设备概览：先 0ms 呈现本地有界镜像，后端取到最新的经 `device://node` 推来并原地 UPSERT。 */
export function useDeviceOverview(deviceId: number) {
  const scope = replicaScopeFromDeviceId(deviceId)
  const [entry, setEntry] = useState<{
    deviceId: number
    overview: NodeOverview | null
  }>(() => ({
    deviceId,
    overview:
      boundedDeviceReplica.get<NodeOverview>(scope, "folders", "overview")
        ?.value ?? null,
  }))
  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | null = null
    const adopt = (next: NodeOverview, preferExisting = false) => {
      boundedDeviceReplica.upsert(scope, "folders", "overview", next)
      setEntry((prev) => ({
        deviceId,
        overview:
          preferExisting && prev.deviceId === deviceId
            ? (prev.overview ?? next)
            : next,
      }))
    }
    const unhydrate = boundedDeviceReplica.onHydrated(() => {
      if (disposed) return
      const hydrated = boundedDeviceReplica.get<NodeOverview>(
        scope,
        "folders",
        "overview"
      )?.value
      if (hydrated) adopt(hydrated, true)
    })
    void subscribe<{ deviceId: number; overview?: NodeOverview }>(
      "device://node",
      (payload) => {
        if (!disposed && payload.deviceId === deviceId && payload.overview)
          adopt(payload.overview)
      }
    )
      .then((off) => {
        if (disposed) off()
        else unsubscribe = off
      })
      .catch(() => {})
    void deviceNode(deviceId)
      .then((node) => {
        if (!disposed && node.overview) adopt(node.overview, true)
      })
      .catch(() => {})
    return () => {
      disposed = true
      unhydrate()
      unsubscribe?.()
    }
  }, [deviceId, scope])
  return entry.deviceId === deviceId
    ? entry.overview
    : (boundedDeviceReplica.get<NodeOverview>(scope, "folders", "overview")
        ?.value ?? null)
}

/** 一次跨设备传输的进度（`device://transfer`）。 */
export interface DeviceTransfer {
  id: number
  deviceId: number
  /** 本机文件。 */
  source: string
  /** 对方的目标路径。 */
  dest: string
  sent: number
  total: number
  state: "running" | "done" | "failed" | "cancelled"
  error: string | null
  /** 对方 → 本机缓存（`device.pull`）：`source` 是对方路径，`dest` 是缓存路径。 */
  pull?: boolean
}

/** 把本机文件传到对方 `dest`（绝对路径）；同一文件再传一次即从断点续上。 */
export const startDeviceTransfer = (
  deviceId: number,
  source: string,
  dest: string
) => call<{ id: number }>("device.transfer", { deviceId, source, dest })
/** 把本机文件传进对方目录 `dir`，文件名不变。 */
export const transferInto = (
  zone: { deviceId: number; dir: string },
  source: string
) =>
  startDeviceTransfer(
    zone.deviceId,
    source,
    `${zone.dir.replace(/\/+$/, "")}/${source.split(/[\\/]/).pop()}`
  )
/** 取消传输（对方保留已收到的部分）。 */
export const cancelDeviceTransfer = (id: number) =>
  call<null>("device.cancelTransfer", { id })

/**
 * 把对方文件拉到本机缓存，返回缓存路径；被取消返回 `null`。`onStarted` 给出取消函数。
 * 按设备与来源认事件：任务可能在 `device.pull` 回复之前就发出事件。
 */
export async function pullDeviceFile(
  deviceId: number,
  source: string,
  onStarted: (cancel: () => void) => void
): Promise<string | null> {
  let off = () => {}
  try {
    return await new Promise<string | null>((resolve, reject) => {
      subscribe<DeviceTransfer>("device://transfer", (event) => {
        if (!event.pull || event.deviceId !== deviceId) return
        if (event.source !== source) return
        if (event.state === "done") resolve(event.dest)
        else if (event.state === "cancelled") resolve(null)
        else if (event.state === "failed") reject(event.error ?? "failed")
      })
        .then((unsubscribe) => {
          off = unsubscribe
          return call<{ id: number }>("device.pull", { deviceId, source })
        })
        .then(({ id }) =>
          onStarted(() => void cancelDeviceTransfer(id).catch(() => {}))
        )
        .catch(reject)
    })
  } finally {
    off()
  }
}

/** 传到这台设备的传输：进行中、失败、取消的留着（可重试 / 移除），完成的自动消失。 */
export function useDeviceTransfers(
  /** `null` 为所有设备 */
  deviceId: number | null,
  onDone?: (dest: string) => void
) {
  const [transfers, setTransfers] = useState<DeviceTransfer[]>([])
  // 完成即从列表消失，小文件一闪而过：由调用方给个完成提示。
  const onDoneRef = useRef(onDone)
  useEffect(() => {
    onDoneRef.current = onDone
  })
  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | null = null
    void subscribe<DeviceTransfer>("device://transfer", (event) => {
      if (disposed || event.pull) return
      if (deviceId != null && event.deviceId !== deviceId) return
      if (event.state === "done") onDoneRef.current?.(event.dest)
      setTransfers((prev) => {
        // 重试是新的 id：同一源与目标只留最新一条。
        const rest = prev.filter(
          (item) =>
            item.id !== event.id &&
            !(item.source === event.source && item.dest === event.dest)
        )
        return event.state === "done" ? rest : [...rest, event]
      })
    })
      .then((off) => {
        if (disposed) off()
        else unsubscribe = off
      })
      .catch(() => {})
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [deviceId])
  const dismiss = useCallback(
    (id: number) =>
      setTransfers((prev) => prev.filter((item) => item.id !== id)),
    []
  )
  return { transfers, dismiss }
}

/** 节点连接状态 → 侧栏的在线状态；`null` 表示还没建立连接。 */
export function nodeOnline(
  status: NodeChannelStatus | null | undefined
): "checking" | "online" | "offline" {
  if (!status || status.state === "connecting") return "checking"
  return status.state === "online" || status.state === "degraded"
    ? "online"
    : "offline"
}

/** 只展示活跃 Mesh 通道实际选中的路径；旧节点或路径尚未选定时不推测。 */
export function activeMeshPath(
  status: NodeChannelStatus | null | undefined
): MeshPath | undefined {
  if (
    (status?.state === "online" || status?.state === "degraded") &&
    status.transport === "mesh" &&
    (status.mesh_path === "direct" || status.mesh_path === "relay")
  ) {
    return status.mesh_path
  }
}

/** 连接失败是否因为还没配免密登录（服务器要密码）。 */
export function needsKeySetup(message: string | null | undefined): boolean {
  return /permission denied|publickey|password/i.test(message ?? "")
}

/** 组网设备（`mesh://<NodeId>`）：没有 ssh 地址，ssh 类操作（免密登录、ssh 回退）用不了。 */
export function isMeshTarget(target: string): boolean {
  return target.startsWith("mesh://")
}

/** 本机能否操作这台设备：组网设备只有管理端能操作（对方入站同样把关），ssh 设备凭 ssh 登录。 */
export function canOperateDevice(
  device: Device,
  meshController: boolean | null
): boolean {
  return !isMeshTarget(device.target) || meshController === true
}
