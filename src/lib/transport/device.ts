// 对方设备上的项目在本机 Berth 里直接用：界面与状态都是本机的，只有属于对方项目的后端调用
// 经节点隧道发给对方 GUI，只传参数与结果。协议是远程访问的同一份客户端（`./remote-line.js`）：
// 命令经本机宿主的 `device_fetch` 转发（宿主到对方这一段是 h2c 多路复用；渲染进程到本机宿主这一段
// 仍是 HTTP/1.1，见 `deviceFetch`），事件流与终端专线经本机宿主 `/__berth/device/<id>`
// （事件流优先复用宿主 `/__berth/events-ws` 聚合通道）转发。
// 线路通断只读本机宿主的设备可达状态（`device://node-status` 的 `line`），会话不自己探测。
//
// 对方的东西在本机的身份：
// - 路径 `berth-device://<设备 id><对方绝对路径>`；
// - 终端 id `berth-device://<设备 id>#<对方终端 id>`；
// - 项目 id 取负：`-(设备 id × 1e6 + 对方 id)`，与本机 id 永不相同；会话 id 同样取负。
// 调用参数里出现这些身份就发给那台设备（换回对方的值），结果里对方的路径、终端与项目 id 换成本机身份。
//
// 隧道分道：终端专线 `/__berth/term` 以及 `terminal_attach_channel` / `terminal_resize_attached`
// 走高优交互道（`berth-lane: interactive`），不排在文件树、转录、大文件下载等普通响应后面；
// 历史分页 `terminal_capture_history` 走后台低优道（`berth-lane: bulk`）。

import { emitAppEvent, HOST_EVENTS_LOST_EVENT } from "@/lib/desktop/platform"
import type { UnsubscribeFn } from "./types"
import {
  createRemoteSession,
  type RemoteLineState,
  type RemoteLiveness,
  type RemoteSession,
} from "./remote-line"
import {
  getElectronDesktopBridge,
  getRemoteBrowserBridge,
  isLocalDesktop,
  isRemoteBrowser,
} from "./detect"
import {
  deliverElectronTerminalChannel,
  invokeElectronHost,
  invokeElectronHostRaw,
  isElectronTerminalChannelAlive,
  type TerminalChannelPacket,
} from "./electron-transport"
import { randomUUID } from "@/lib/utils"
import type { NodeTerminal } from "@/lib/devices"
import type { TerminalDescriptor } from "@/lib/types"

/** `device.stats` 的快照。字节为单位；`at` 毫秒；`load` 没有时为 null。 */
export interface DeviceStats {
  at: number
  host: string
  os: string
  arch: string
  uptime: number
  cpu: { percent: number; cores: number }
  load: [number, number, number] | null
  memory: { used: number; total: number }
  swap: { used: number; total: number }
  disks: { mount: string; used: number; total: number }[]
  net: { rx: number; tx: number }
  /** 网卡地址，IPv4 在前；旧版节点不报 */
  addrs?: string[]
}

/** 一台设备的资源快照。id 0 是本机。失败抛 `device.*` 错误码。 */
export async function deviceStats(id: number): Promise<DeviceStats> {
  // 动态引入：runtime-bridge 反过来引 transport，静态引入会成环。
  const { runtimeBridgeOperation } = await import("@/lib/runtime-bridge")
  const response = await runtimeBridgeOperation<DeviceStats>({
    method: "device.stats",
    params: { deviceId: id },
  })
  if (!response.ok) throw new Error(response.error.message)
  return response.result
}

/** 对方身份的统一前缀；只有本目录能写它，别处用下面的函数（eslint 把关）。 */
export const PREFIX = "berth-device://"
const ID_SPAN = 1_000_000

/** 设备路径的根前缀 `berth-device://<设备 id>`（其后是对方的绝对路径）；不是设备路径返回 `null`。 */
export function deviceRoot(path: string): string | null {
  return path.match(/^berth-device:\/\/\d+(?=\/)/)?.[0] ?? null
}

/** 对方项目 / 文件在本机的路径。 */
export function devicePath(deviceId: number, path: string): string {
  return `${PREFIX}${deviceId}${path}`
}

/** 对方终端在本机的 id。 */
export function deviceTerminalId(deviceId: number, terminalId: string): string {
  return `${PREFIX}${deviceId}#${terminalId}`
}

/** 对方项目在本机的 id。 */
export function deviceFolderId(deviceId: number, folderId: number): number {
  return -(deviceId * ID_SPAN + folderId)
}

/**
 * 本机身份的项目 id / 路径 / 终端 id 在哪台设备上：对方的给出设备 id，本机（含空值）为 0。
 * 设备级数据（工具、专家、启动清单）按它取，与 `routeArgs` 认对方身份的规则一致。
 */
export function deviceOf(ref: number | string | null | undefined): number {
  if (typeof ref === "number") return parseDeviceFolderId(ref)?.deviceId ?? 0
  return ref ? (parseDeviceRef(ref)?.deviceId ?? 0) : 0
}

/** 对方会话在本机的 id：编码同项目 id。 */
export const deviceConversationId = deviceFolderId

/** 本机 id 是不是对方项目的；是则给出设备与对方 id。 */
export function parseDeviceFolderId(
  id: number
): { deviceId: number; folderId: number } | null {
  if (!(id < 0)) return null
  return { deviceId: Math.floor(-id / ID_SPAN), folderId: -id % ID_SPAN }
}

/** 本机身份的路径 / 终端 id → 设备与对方的值；不是对方的返回 `null`。 */
export function parseDeviceRef(
  value: string
): { deviceId: number; value: string } | null {
  if (!value.startsWith(PREFIX)) return null
  const rest = value.slice(PREFIX.length)
  const end = rest.search(/[/#]/)
  const deviceId = Number(rest.slice(0, end))
  if (end <= 0 || !(deviceId > 0)) return null
  // 路径保留开头的 `/`，终端 id 去掉 `#`。
  return {
    deviceId,
    value: rest[end] === "#" ? rest.slice(end + 1) : rest.slice(end),
  }
}

/** 文件在它所在设备上的真实路径：给终端、Agent、剪贴板用（它们不认识本机身份）；本机路径原样返回。 */
export function hostPath(path: string): string {
  return parseDeviceRef(path)?.value ?? path
}

// 会话 id 与项目 id 同样取负（`deviceConversationId`）。按键名认是通用兜底（参数、事件、结果都适用）；
// 结果里键名不是这些的 id（如实体主键 `id`）认不出，必须登记在 `RESULT_IDS`。
// ponytail: 对方 id 须小于 ID_SPAN（1e6）；超过要改编码。
const NEGATED_ID_KEY =
  /^(folderId|folder_id|parent_id|parentId|folderIds|folder_ids|conversationId|conversation_id)$/
const TERMINAL_ID_KEY = /^(terminalId|terminal_id)$/

/**
 * 深拷贝并替换：`onString(文本, 键)` / `onFolderId` 返回新值。字节数组与类实例原样保留。
 */
function mapValue(
  value: unknown,
  onString: (text: string, key: string) => string,
  onFolderId: (id: number) => number,
  key = ""
): unknown {
  if (typeof value === "string") return onString(value, key)
  if (typeof value === "number")
    return NEGATED_ID_KEY.test(key) ? onFolderId(value) : value
  if (Array.isArray(value))
    return value.map((item) => mapValue(item, onString, onFolderId, key))
  if (
    value === null ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return value
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      mapValue(v, onString, onFolderId, k),
    ])
  )
}

/**
 * 只读探测参数树中是否包含远端设备路径/终端引用或负 id 映射，未命中时避免整树深拷贝。
 */
function hasDeviceRef(value: unknown, key = ""): boolean {
  if (typeof value === "string") {
    return value.startsWith(PREFIX) && parseDeviceRef(value) !== null
  }
  if (typeof value === "number") {
    return value < 0 && NEGATED_ID_KEY.test(key)
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasDeviceRef(value[i], key)) return true
    }
    return false
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return false
  }
  const record = value as Record<string, unknown>
  for (const k in record) {
    if (
      Object.prototype.hasOwnProperty.call(record, k) &&
      hasDeviceRef(record[k], k)
    ) {
      return true
    }
  }
  return false
}

/**
 * 参数里指向对方的调用：返回设备 id 与换成对方值的参数；本机调用返回 `null`。
 * 一次调用只能指向一台设备。
 */
export function routeArgs(
  args: Record<string, unknown> | undefined
): { deviceId: number; args: Record<string, unknown> } | null {
  if (!args || !hasDeviceRef(args)) return null
  let device: number | null = null
  const claim = (deviceId: number) => {
    if (device !== null && device !== deviceId)
      throw new Error("a call cannot span two devices")
    device = deviceId
  }
  const mapped = mapValue(
    args,
    (text) => {
      const parsed = parseDeviceRef(text)
      if (!parsed) return text
      claim(parsed.deviceId)
      return parsed.value
    },
    (id) => {
      const parsed = parseDeviceFolderId(id)
      if (!parsed) return id
      claim(parsed.deviceId)
      return parsed.folderId
    }
  ) as Record<string, unknown>
  return device === null ? null : { deviceId: device, args: mapped }
}

/** 原始字节调用的参数都在头里（URL 编码）：哪个头是对方的终端 id / 路径就发给那台设备，头里换成对方的值。 */
export function routeHeaders(
  headers: Record<string, string>
): { deviceId: number; headers: Record<string, string> } | null {
  let device: number | null = null
  const routed: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    const parsed = parseDeviceRef(decodeURIComponent(value))
    if (!parsed) {
      routed[name] = value
      continue
    }
    if (device !== null && device !== parsed.deviceId)
      throw new Error("a call cannot span two devices")
    device = parsed.deviceId
    routed[name] = encodeURIComponent(parsed.value)
  }
  return device === null ? null : { deviceId: device, headers: routed }
}

/** 各设备打开的项目根（对方绝对路径）：结果里据此认出对方路径。 */
const roots = new Map<number, string[]>()

/**
 * 对方的结果 / 事件载荷换成本机身份：项目根下的路径与终端 id 加前缀，项目 id 取负。
 * `touched` 表示载荷里有没有对方的路径、终端或项目 id。
 */
function localize(
  deviceId: number,
  value: unknown
): { value: unknown; touched: boolean } {
  const known = roots.get(deviceId) ?? []
  let touched = false
  // ponytail: 只认已知项目根下的字符串为路径；正文恰以项目根开头时也会被加前缀（极少见）。
  const mapped = mapValue(
    value,
    (text, key) => {
      if (TERMINAL_ID_KEY.test(key) && text && !text.startsWith(PREFIX)) {
        touched = true
        return deviceTerminalId(deviceId, text)
      }
      const hit = known.some(
        (root) =>
          text === root ||
          text.startsWith(root.endsWith("/") ? root : `${root}/`)
      )
      if (!hit) return text
      touched = true
      return devicePath(deviceId, text)
    },
    (id) => {
      if (!(id > 0)) return id
      touched = true
      return deviceFolderId(deviceId, id)
    }
  )
  return { value: mapped, touched }
}

/**
 * 经本机宿主转发给对方 GUI 的一个请求（`device_fetch`）：回的是 `[u32 头长][{status, headers}][体]`。
 * Electron 桌面端经当前活跃的 `ElectronTransport` 调本机宿主，远程浏览器经 `window.__BERTH_REMOTE__` 调本机宿主。
 * 每个跨设备调用在整个远程往返期间都占用本机一个 HTTP/1.1 连接；Electron 下它走独立连接池，
 * 不挡本机 RPC（`electron-transport.ts` 的 `hostRequestBase`）。
 */
async function deviceFetch(
  deviceId: number,
  path: string,
  init: RequestInit
): Promise<Response> {
  if (init.signal?.aborted) throw new DOMException("Aborted", "AbortError")
  const useElectronHost = isLocalDesktop()
  const remoteBridge = useElectronHost ? null : getRemoteBrowserBridge()
  if (!useElectronHost && !remoteBridge) {
    throw new Error("Remote browser bridge is unavailable for device_fetch")
  }
  const token = randomUUID()
  const cancel = () => {
    if (useElectronHost) {
      void invokeElectronHost("device_fetch_cancel", { token }).catch(() => {})
      return
    }
    void remoteBridge!.invoke("device_fetch_cancel", { token }).catch(() => {})
  }
  init.signal?.addEventListener("abort", cancel, { once: true })
  try {
    const body =
      typeof init.body === "string"
        ? new TextEncoder().encode(init.body)
        : init.body
          ? new Uint8Array(init.body as ArrayBufferLike)
          : new Uint8Array()
    // 原始字节 invoke 会把 Content-Type 覆写为 application/octet-stream，
    // 用自定义头保留原始类型，由 Rust 端还原后再发给对方 GUI。
    const forwardHeaders: Record<string, string> = {}
    let contentType: string | undefined
    if (init.headers) {
      const entries =
        init.headers instanceof Headers
          ? Array.from(init.headers.entries())
          : Array.isArray(init.headers)
            ? init.headers
            : Object.entries(init.headers as Record<string, string>)
      for (const [k, v] of entries) {
        if (k.toLowerCase() === "content-type") contentType = v
        else forwardHeaders[k] = v
      }
    }
    if (contentType) forwardHeaders["berth-content-type"] = contentType
    const normalizedPath = path.startsWith("/") ? path : `/${path}`
    const headers: Record<string, string> = {
      ...forwardHeaders,
      "berth-device": String(deviceId),
      "berth-path": normalizedPath,
      "berth-method": init.method ?? "GET",
      "berth-token": token,
    }
    const raw = useElectronHost
      ? await invokeElectronHostRaw<ArrayBuffer>(
          "device_fetch",
          body,
          headers,
          init.signal ?? undefined
        )
      : await remoteBridge!.invoke<ArrayBuffer>("device_fetch", body, {
          headers,
        })
    if (init.signal?.aborted) throw new DOMException("Aborted", "AbortError")
    const bytes = new Uint8Array(raw)
    const len = new DataView(raw).getUint32(0)
    const head = JSON.parse(
      new TextDecoder().decode(bytes.subarray(4, 4 + len))
    ) as { status: number; headers: [string, string][] }
    const empty = head.status === 204 || head.status === 304
    return new Response(empty ? null : bytes.slice(4 + len), {
      status: head.status,
      headers: head.headers,
    })
  } finally {
    init.signal?.removeEventListener("abort", cancel)
  }
}

/**
 * 对方宿主自己的事件：它的窗口、设置、更新、它连的设备、它的标签页。与本机无关，不订——
 * 载荷里常有对方项目的路径（如它的设备概览），按路径判断会被误当成对方项目的数据灌进本机状态。
 */
const HOST_EVENT = /^(app:\/\/|app_|device:\/\/|primary-tabs:\/\/|backup:\/\/)/

type Handler = (payload: unknown) => void

/** 连线状态：`error` 是最近一次没连上的原因（`device.connect` 的错误或断线原因）。 */
export interface DeviceLineState {
  open: boolean
  error: unknown
}

interface Device {
  session: RemoteSession
  /** 事件名 → (回调 → 是否只要关于对方项目的)。 */
  listeners: Map<string, Map<Handler, boolean>>
  state: DeviceLineState
}

const devices = new Map<number, Device>()
/** 广播订阅（本机订的事件，各设备上关于对方项目的同名事件也要）：设备后连上时补订。 */
const broadcasts = new Map<string, Map<Handler, boolean>>()
const stateWatchers = new Set<() => void>()

let wakeListenerInstalled = false
function ensureWakeListener() {
  if (wakeListenerInstalled || typeof window === "undefined") return
  wakeListenerInstalled = true
  const notifyWake = () => {
    if (devices.size === 0) return
    void import("@/lib/runtime-bridge")
      .then(({ runtimeBridgeOperation }) =>
        runtimeBridgeOperation({ method: "device.reconnect", params: {} })
      )
      .catch(() => {})
  }
  window.addEventListener("online", notifyWake)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") notifyWake()
  })
}

function listen(
  device: Device,
  event: string,
  handler: Handler,
  scoped: boolean
) {
  let handlers = device.listeners.get(event)
  if (!handlers) {
    handlers = new Map()
    device.listeners.set(event, handlers)
    device.session.setEvents([...device.listeners.keys()])
  }
  handlers.set(handler, scoped)
  return () => {
    handlers.delete(handler)
    if (handlers.size > 0) return
    device.listeners.delete(event)
    device.session.setEvents([...device.listeners.keys()])
  }
}

/** 本机宿主上一台设备的可达状态（`device://node-status` 的 `line`，宿主 `devices::compose_line`）。 */
export type DeviceLine = RemoteLineState

/** 读宿主可达状态的入口；测试可替换。 */
export interface DeviceLineHost {
  /** 订 `device://node-status`（各设备共用一个事件名，按 `deviceId` 分）。 */
  watch(
    handler: (payload: { deviceId: number; line?: DeviceLine }) => void
  ): Promise<UnsubscribeFn>
  /** `device.reconnect { deviceId }`：没建节点连接就建、立即重连并请宿主复核，回当前状态。 */
  reconnect(deviceId: number): Promise<DeviceLine | null>
}

const lineHost: DeviceLineHost = {
  async watch(handler) {
    // 动态引入：platform 反过来引 transport，静态引入会成环。`device://` 是宿主事件（`HOST_EVENT`），
    // 只走本机事件流（远程浏览器里是它所连宿主的事件流），不在各设备会话上订。
    const { subscribe } = await import("@/lib/platform")
    return subscribe("device://node-status", handler)
  },
  async reconnect(deviceId) {
    const { runtimeBridgeOperation } = await import("@/lib/runtime-bridge")
    const response = await runtimeBridgeOperation<{ line?: DeviceLine }>({
      method: "device.reconnect",
      params: { deviceId },
    })
    if (!response.ok) throw new Error(response.error.message)
    return response.result?.line ?? null
  },
}

/**
 * 这台设备的会话（没有就建）。通断只读宿主的可达状态（`host`）：宿主报 `online` 时经 `connect`
 * （`device.connect`，顺带判定对方 GUI）取一次本机回环端口，离开 `online` 即作废、下次 `online` 重取；
 * 不在线时调用立即失败或排队（见 `remote-line.js` 的 `liveness`），重试与退避都在宿主。
 */
export function deviceSession(
  deviceId: number,
  connect: () => Promise<number>,
  host: DeviceLineHost = lineHost
): Device {
  ensureWakeListener()
  const existing = devices.get(deviceId)
  if (existing) return existing
  // 端口两条线共用；取失败就作废（宿主随即推 `unavailable` 等状态，不在线时不会再来取）。
  let port: Promise<number> | null = null
  const ensurePort = () => {
    if (!port) {
      const fetching = connect()
      port = fetching
      fetching.catch(() => {
        if (port === fetching) port = null
      })
    }
    return port
  }
  const liveness: RemoteLiveness = {
    subscribe(cb) {
      let stopped = false
      let off: UnsubscribeFn | null = null
      const apply = (line: DeviceLine | null | undefined) => {
        if (stopped || !line) return
        if (line.state === "online") void ensurePort().catch(() => {})
        else port = null
        cb(line)
      }
      // 先订上推送再取初始状态，不漏中间的变化。
      void host
        .watch((payload) => {
          if (payload?.deviceId === deviceId) apply(payload.line)
        })
        .then(
          (unsubscribe) => {
            if (stopped) unsubscribe()
            else off = unsubscribe
          },
          () => {}
        )
        .then(() => (stopped ? null : host.reconnect(deviceId)))
        .then(apply)
        .catch(() => {})
      return () => {
        stopped = true
        off?.()
      }
    },
    // 复核结果经推送到达；这里的返回值不用，免得宿主状态没变时立刻重发失败的调用。
    recheck() {
      void host.reconnect(deviceId).catch(() => {})
    },
  }
  const device: Device = {
    session: createRemoteSession({
      isLoopback: false,
      liveness,
      base() {
        // 远程浏览器与 Electron 桌面均经本机宿主的 `/__berth/device/<id>` 转发流式专线
        // （端口仍要先取，`device.connect` 负责把到对方的回环端口开起来）
        return ensurePort().then((value) => {
          if (isRemoteBrowser()) {
            return `${location.origin}/__berth/device/${deviceId}`
          }
          const electronBridge = getElectronDesktopBridge()
          if (electronBridge && isLocalDesktop()) {
            const base = electronBridge.getHostBaseUrl()
            return `${base.replace(/\/+$/, "")}/__berth/device/${deviceId}`
          }
          return `http://localhost:${value}`
        })
      },
      eventsMuxOrigin() {
        const electronBridge = getElectronDesktopBridge()
        if (electronBridge && isLocalDesktop()) {
          return electronBridge.getHostBaseUrl()
        }
        return undefined
      },
      // 端口开着 Rust 那边才有到对方的客户端：先确保端口已开（会话只在宿主报 online 时发请求）。
      async request(path, init) {
        await ensurePort()
        return deviceFetch(deviceId, path, init)
      },
      deliver: (channel, packet) => {
        if (isLocalDesktop()) {
          deliverElectronTerminalChannel(
            channel,
            packet as TerminalChannelPacket
          )
          return
        }
        getRemoteBrowserBridge()?.deliverTerminalChannel(
          channel,
          packet as TerminalChannelPacket
        )
      },
      alive: (channel) => {
        if (isLocalDesktop()) {
          return isElectronTerminalChannelAlive(channel)
        }
        return (
          getRemoteBrowserBridge()?.isTerminalChannelAlive(channel) ?? false
        )
      },
      onEvent(name, payload) {
        const handlers = device.listeners.get(name)
        if (!handlers) return
        // 广播的事件只转发关于对方项目的（带对方路径 / id 的）；按对方终端 id 订的全收。
        const local = localize(deviceId, payload)
        for (const [handler, scoped] of handlers)
          if (local.touched || !scoped) handler(local.value)
      },
      // 对方丢了这一页的状态：终端已各自重新 attach，排队的调用重发；目录监听等由订阅方补拉。
      onReset() {
        void emitAppEvent(HOST_EVENTS_LOST_EVENT, { deviceId })
      },
      onState(open, error) {
        device.state = { open, error: open ? null : error }
        for (const watcher of stateWatchers) watcher()
      },
      notice(text) {
        void import("@/lib/notify").then(({ toast }) => toast.warning(text))
      },
    }),
    listeners: new Map(),
    state: { open: false, error: null },
  }
  devices.set(deviceId, device)
  for (const [event, handlers] of broadcasts)
    for (const [handler, scoped] of handlers)
      listen(device, event, handler, scoped)
  return device
}

/** 设备已删除：关掉它的会话（定时器、连接、重连探测），排队的调用以 AbortError 结束。 */
export function forgetDevice(deviceId: number): void {
  terminalLists.delete(deviceId)
  const device = devices.get(deviceId)
  if (!device) return
  devices.delete(deviceId)
  roots.delete(deviceId)
  device.session.dispose()
}

/**
 * 结果里按键名认不出的设备身份，按命令登记（路径以 `.` 分隔，数组逐项）：
 * - `"id"`：取负换成本机身份（项目、会话同一编码）；
 * - `"drop"`：置 `null`。`project_id` 不换身份：对方项目的成员由设备项目列表单独管
 *   （`device-projects.tsx` 同样置空），留着对方的值会与本机同号项目混在一起。
 * 新增返回带主键实体的命令时登记在这里，`device.test.ts` 的守护清单会提醒。
 */
const FOLDER_DETAIL = {
  id: "id",
  project_id: "drop",
  "project.main_folder_id": "id",
} as const
export const RESULT_IDS: Record<string, Record<string, "id" | "drop">> = {
  resolve_project_agent_session: { "conversation.id": "id" },
  get_folder_conversation: { "summary.id": "id" },
  get_folder: FOLDER_DETAIL,
  open_folder: FOLDER_DETAIL,
  open_folder_by_id: FOLDER_DETAIL,
  open_folder_in_workspace: FOLDER_DETAIL,
  open_worktree_folder: FOLDER_DETAIL,
  update_folder_alias: FOLDER_DETAIL,
  rename_worktree: FOLDER_DETAIL,
}

/** 按 `RESULT_IDS` 换一个结果（原地改，结果已是 `localize` 的深拷贝）。 */
function applyResultIds(command: string, deviceId: number, value: unknown) {
  const paths = RESULT_IDS[command]
  if (!paths) return value
  for (const [path, kind] of Object.entries(paths)) {
    const keys = path.split(".")
    const visit = (node: unknown, depth: number): void => {
      if (Array.isArray(node)) return node.forEach((item) => visit(item, depth))
      if (!node || typeof node !== "object") return
      const record = node as Record<string, unknown>
      const key = keys[depth]
      if (depth < keys.length - 1) return visit(record[key], depth + 1)
      if (kind === "drop") {
        if (key in record) record[key] = null
      } else if (typeof record[key] === "number" && record[key] > 0) {
        record[key] = deviceFolderId(deviceId, record[key])
      }
    }
    visit(value, 0)
  }
  return value
}

/** 发给这台设备的调用（参数已换成对方的值），结果换回本机身份。 */
export async function deviceCall<T>(
  device: Device,
  deviceId: number,
  command: string,
  payload: unknown,
  headers?: Record<string, string>,
  signal?: AbortSignal,
  onCall?: (id: string) => void
): Promise<T> {
  const value = await device.session.call<unknown>(
    command,
    payload,
    headers,
    signal,
    onCall
  )
  return applyResultIds(command, deviceId, localize(deviceId, value).value) as T
}

/** 按对方终端 id 订的事件（如 `terminal://exit/<id>`）：只在那台设备上订，全收。 */
export function subscribeDevice(
  device: Device,
  event: string,
  handler: Handler
): UnsubscribeFn {
  return listen(device, event, handler, false)
}

/**
 * 各设备命令线上的同名事件（关于对方项目的）也交给 `handler`，之后连上的设备同样。
 * `scoped` 为 false 时全收：只作唤醒、不带路径的事件（如 `agent://changed`）按项目过滤会全被丢掉。
 */
export function subscribeDevices(
  event: string,
  handler: Handler,
  scoped = true
): UnsubscribeFn {
  if (HOST_EVENT.test(event)) return () => {}
  let handlers = broadcasts.get(event)
  if (!handlers) {
    handlers = new Map()
    broadcasts.set(event, handlers)
  }
  handlers.set(handler, scoped)
  const offs = [...devices.values()].map((device) =>
    listen(device, event, handler, scoped)
  )
  return () => {
    handlers.delete(handler)
    if (handlers.size === 0) broadcasts.delete(event)
    for (const off of offs) off()
  }
}

/** 当前是否存在已注册或已连接的远端设备（无远端设备时本机调用可走零拷贝快路径）。 */
export function hasRemoteDevices(): boolean {
  return devices.size > 0 || roots.size > 0 || terminalLists.size > 0
}

/** 这台设备的连线状态；还没建会话时为 `null`。 */
export function deviceLineState(deviceId: number): DeviceLineState | null {
  return devices.get(deviceId)?.state ?? null
}

/** 任一设备连线状态变化时回调。 */
export function watchDeviceLines(watcher: () => void): UnsubscribeFn {
  stateWatchers.add(watcher)
  return () => stateWatchers.delete(watcher)
}

/** 记下这台设备打开的项目根，结果里据此把对方路径换成本机身份。 */
export function setDeviceRoots(deviceId: number, paths: string[]) {
  roots.set(deviceId, paths)
}

/** 对方终端清单等对方卡住时也不能挂住本机：超时按「这一轮没取到」处理。 */
const LIST_TIMEOUT_MS = 5000

/**
 * 各设备终端清单（本机身份），每台设备一份：节点概览带来的 `terminals`（`adoptNodeTerminals`）与
 * 对方 GUI 隧道的 `terminal_list_sessions`（`listDeviceTerminals`）谁后到用谁。
 * 没有记录 = 还不知道这台设备有哪些终端（刚启动、旧版节点且隧道没通）。`forgetDevice` 清掉。
 */
const terminalLists = new Map<number, TerminalDescriptor[]>()

/**
 * 节点概览里的终端（对方本机的值）换成本机身份存进清单；概览缺的字段沿用隧道取到过的，否则给空值。
 * `backendInstanceId` / `shell` / `initialCwd` 的空串表示「未知」（旧节点概览不带、隧道也没取到过），
 * 不是真值；这样的 tab 只留在内存里，不进 `save_primary_tabs`（`tab-store.ts::primaryTabInvalidField`）。
 * `null`：新版节点这次没取到（对方 termd 没运行、超时等），清掉这台的清单——不作准，tab 一律保留。
 */
export function adoptNodeTerminals(
  deviceId: number,
  terminals: NodeTerminal[] | null
): void {
  if (!terminals) {
    terminalLists.delete(deviceId)
    return
  }
  const known = new Map(
    (terminalLists.get(deviceId) ?? []).map((item) => [item.terminalId, item])
  )
  const local = localize(deviceId, terminals).value as NodeTerminal[]
  terminalLists.set(
    deviceId,
    local.map((item) => {
      const prev = known.get(item.terminalId)
      return {
        processId: null,
        createdAt: "",
        exitedAt: null,
        ...prev,
        terminalId: item.terminalId,
        backendInstanceId:
          item.backendInstanceId || prev?.backendInstanceId || "",
        folderId: item.folderId,
        ownership: item.ownership,
        title: item.title,
        initialCwd: item.initialCwd || prev?.initialCwd || item.cwd || "",
        shell: item.shell || prev?.shell || "",
        cwd: item.cwd,
        agentId: item.agentId,
        status: item.status,
      }
    })
  )
}

/**
 * 各设备的终端（本机身份），与本机终端合成同一份清单（`terminal-inventory-query.ts`）。
 * 隧道通着的设备先现取一次覆盖清单；`authoritative` 是清单可作准的设备：这一轮隧道取到了，
 * 或有清单且 `online(设备 id)`。不作准的设备不出清单，它的终端 tab 由调用方保留、不当已关闭。
 */
export async function listDeviceTerminals(
  online: (deviceId: number) => boolean
): Promise<{ descriptors: TerminalDescriptor[]; authoritative: number[] }> {
  const fetched = new Set<number>()
  await Promise.all(
    [...devices]
      .filter(([, device]) => device.session.open)
      .map(async ([deviceId, device]) => {
        const list = await Promise.race([
          deviceCall<TerminalDescriptor[]>(
            device,
            deviceId,
            "terminal_list_sessions",
            {}
          ),
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), LIST_TIMEOUT_MS)
          ),
        ]).catch(() => null)
        if (!list) return
        terminalLists.set(deviceId, list)
        fetched.add(deviceId)
      })
  )
  const authoritative = [...terminalLists.keys()]
    .filter((deviceId) => fetched.has(deviceId) || online(deviceId))
    .sort((a, b) => a - b)
  return {
    descriptors: authoritative.flatMap(
      (deviceId) => terminalLists.get(deviceId) ?? []
    ),
    authoritative,
  }
}
