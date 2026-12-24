/**
 * Electron 桌面薄壳传输层：
 * - 常规业务 RPC 通过 `createRemoteSession` 连接本地 `berth-desktop-host`（`127.0.0.1:<port>`），
 *   会话凭证由 Electron Main 进程经 `webRequest.onBeforeSendHeaders` 自动注入，
 *   渲染进程不接触明文凭证，也不依赖 `window.__TAURI_INTERNALS__`。
 * - 桌面专属命令按白名单路由到 `window.berthDesktop`（`BerthDesktopBridge`）。
 */

import {
  getElectronDesktopBridge,
  type BerthDesktopBridge,
  type DesktopUpdateState,
} from "./detect"
import { createRemoteSession, type RemoteSession } from "./remote-line"
import type { CallOptions, Transport, UnsubscribeFn } from "./types"
import {
  emitAppEvent,
  HOST_EVENTS_LOST_EVENT,
  HOST_REPLACED_EVENT,
  subscribeLocalAppEvent,
} from "@/lib/desktop/platform"

export interface TerminalChannelPacket {
  index: number
  message: ArrayBuffer
}

export interface TerminalChannelRegistration {
  channelId: number
  ref: string
  dispose: () => void
}

/** 当前活跃的 ElectronTransport 分发表，供 device.ts 在 Electron 模式下分发跨设备终端输出与转发宿主命令。 */
let activeElectronHostBridge: {
  deliver: (channelId: number, packet: TerminalChannelPacket) => void
  isAlive: (channelId: number) => boolean
  invokeRaw: <T>(
    command: string,
    body: Uint8Array,
    headers: Record<string, string>,
    signal?: AbortSignal
  ) => Promise<T>
  invoke: <T>(
    command: string,
    args?: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<T>
} | null = null

/** 向当前活跃的 ElectronTransport 投递终端通道数据包。 */
export function deliverElectronTerminalChannel(
  channelId: number,
  packet: TerminalChannelPacket
): void {
  activeElectronHostBridge?.deliver(channelId, packet)
}

/** 查询当前活跃的 ElectronTransport 中指定终端通道是否仍然存活。 */
export function isElectronTerminalChannelAlive(channelId: number): boolean {
  return activeElectronHostBridge?.isAlive(channelId) ?? false
}

/** 通过当前活跃的 ElectronTransport 向本机宿主发起原始字节命令调用（如 `device_fetch`）。 */
export function invokeElectronHostRaw<T>(
  command: string,
  body: Uint8Array,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<T> {
  if (!activeElectronHostBridge) {
    return Promise.reject(
      new Error(`Electron host transport is unavailable for ${command}`)
    )
  }
  return activeElectronHostBridge.invokeRaw<T>(command, body, headers, signal)
}

/** 通过当前活跃的 ElectronTransport 向本机宿主发起 JSON 命令调用（如 `device_fetch_cancel`）。 */
export function invokeElectronHost<T>(
  command: string,
  args?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  if (!activeElectronHostBridge) {
    return Promise.reject(
      new Error(`Electron host transport is unavailable for ${command}`)
    )
  }
  return activeElectronHostBridge.invoke<T>(command, args, signal)
}

/** 将 Electron 契约的 DesktopUpdateState 映射为前端 AppUpdateState 格式。 */
function mapDesktopUpdateState(
  state: DesktopUpdateState | null | undefined,
  seq: number
): Record<string, unknown> {
  if (!state) {
    return { seq, status: "idle" }
  }
  switch (state.status) {
    case "downloading":
      return {
        seq,
        status: "downloading",
        downloaded: state.progress ?? 0,
        total: 100,
        version: state.version,
      }
    case "downloaded":
      return {
        seq,
        status: "ready_to_restart",
        version: state.version,
      }
    case "error":
      return {
        seq,
        status: "error",
        version: state.version,
        error: state.error,
      }
    case "idle":
    case "checking":
    case "available":
    default:
      return {
        seq,
        status: "idle",
        version: state.version,
      }
  }
}

/** 将系统剪贴板返回的文件路径数组转换为前端期望的元数据格式。 */
function mapClipboardPaths(
  paths: readonly string[]
): Array<{ absPath: string; name: string; kind: "file" | "dir" }> {
  return paths.map((rawPath) => {
    const trimmed = rawPath.replace(/[\\/]+$/, "")
    const isDir = rawPath.length > 1 && /[\\/]$/.test(rawPath)
    const parts = trimmed.split(/[\\/]/)
    const name = parts[parts.length - 1] || rawPath
    return { absPath: rawPath, name, kind: isDir ? "dir" : "file" }
  })
}

const DEVICE_FETCH_PATH = "/__berth/invoke/device_fetch"

/**
 * `device_fetch` 在整个远程往返期间占着一个连接。Chromium 按主机名分 HTTP/1.1 连接池（每个 6 个），
 * 把它发到 `localhost`（同一宿主、同一端口），远端慢或掉线时本机 RPC 不再排在它后面。
 * 取消请求（`device_fetch_cancel`）仍走 `127.0.0.1`，不被挡住。
 * ponytail: 设备流量自身仍共用 6 个连接；不够再把命令通道迁到多路复用（WS / h2）。
 */
export function hostRequestBase(base: string, path: string): string {
  return path === DEVICE_FETCH_PATH
    ? base.replace("://127.0.0.1:", "://localhost:")
    : base
}

export class ElectronTransport implements Transport {
  private readonly bridge: BerthDesktopBridge
  private readonly session: RemoteSession
  private hostBaseUrl: string
  private readonly listeners = new Map<
    string,
    Set<(payload: unknown) => void>
  >()
  private readonly terminalChannels = new Map<
    number,
    (packet: TerminalChannelPacket) => void
  >()
  private readonly cleanupFns: Array<() => void> = []
  private nextChannelId = 1
  private updateSeq = 0

  constructor(bridge?: BerthDesktopBridge) {
    const resolved = bridge ?? getElectronDesktopBridge()
    if (!resolved) {
      throw new Error(
        "Electron desktop bridge (window.berthDesktop) is unavailable"
      )
    }
    this.bridge = resolved
    this.hostBaseUrl = resolved.getHostBaseUrl()
    this.session = createRemoteSession({
      base: () => this.hostBaseUrl,
      request: (path, init) =>
        fetch(`${hostRequestBase(this.hostBaseUrl, path)}${path}`, init),
      eventsMuxOrigin: () => this.hostBaseUrl,
      isLoopback: true,
      deliver: (channel, packet) => {
        this.deliverTerminalChannel(channel, packet)
      },
      alive: (channel) => this.isTerminalChannelAlive(channel),
      onEvent: (name, payload) => {
        this.dispatchEvent(name, payload)
      },
      onReset: () => {
        // 不刷新页面：终端各自重新 attach，工作区状态由订阅方补拉。
        void emitAppEvent(HOST_EVENTS_LOST_EVENT)
      },
      notice: () => {
        // 界面不弹多余提示文字。
      },
    })

    // 监听开发态宿主二进制热替换/重启事件，无缝切换到新端口与新凭证而不刷新窗口
    this.cleanupFns.push(
      this.bridge.onHostChanged(({ hostBaseUrl }) => {
        if (!hostBaseUrl || hostBaseUrl === this.hostBaseUrl) return
        this.hostBaseUrl = hostBaseUrl
        this.session.reconnect?.()
        void emitAppEvent(HOST_REPLACED_EVENT)
      })
    )

    // 接收同窗口前端事件广播
    this.cleanupFns.push(
      subscribeLocalAppEvent(({ event, payload }) => {
        this.dispatchEvent(event, payload)
      })
    )

    // 接收 Electron Main 推送的内置浏览器事件
    if (typeof this.bridge.browser?.onEvent === "function") {
      this.cleanupFns.push(
        this.bridge.browser.onEvent((event, payload) => {
          this.dispatchEvent(event, payload)
        })
      )
    }

    const hostBridge = {
      deliver: (channelId: number, packet: TerminalChannelPacket) => {
        this.deliverTerminalChannel(channelId, packet)
      },
      isAlive: (channelId: number) => this.isTerminalChannelAlive(channelId),
      invokeRaw: <T>(
        command: string,
        body: Uint8Array,
        headers: Record<string, string>,
        signal?: AbortSignal
      ) => this.session.call<T>(command, body, headers, signal),
      invoke: <T>(
        command: string,
        args?: Record<string, unknown>,
        signal?: AbortSignal
      ) => this.session.call<T>(command, args ?? {}, undefined, signal),
    }
    activeElectronHostBridge = hostBridge
    this.cleanupFns.push(() => {
      if (activeElectronHostBridge === hostBridge) {
        activeElectronHostBridge = null
      }
    })
  }

  private dispatchEvent(name: string, payload: unknown): void {
    const set = this.listeners.get(name)
    if (!set) return
    for (const handler of [...set]) {
      handler(payload)
    }
  }

  /** 注册一路终端输出回调，返回传给 `terminal_attach_channel` 的 `__CHANNEL__:<id>` 引用。 */
  registerTerminalChannel(
    handler: (packet: TerminalChannelPacket) => void
  ): TerminalChannelRegistration {
    const channelId = this.nextChannelId++
    this.terminalChannels.set(channelId, handler)
    return {
      channelId,
      ref: `__CHANNEL__:${channelId}`,
      dispose: () => {
        this.terminalChannels.delete(channelId)
      },
    }
  }

  deliverTerminalChannel(
    channelId: number,
    packet: TerminalChannelPacket
  ): void {
    const handler = this.terminalChannels.get(channelId)
    if (handler) handler(packet)
  }

  isTerminalChannelAlive(channelId: number): boolean {
    return this.terminalChannels.has(channelId)
  }

  /** 按白名单将桌面专属命令路由到 window.berthDesktop；未命中返回 undefined 交由宿主 RPC 处理。 */
  private async callDesktopCommand<T>(
    command: string,
    args?: Record<string, unknown>
  ): Promise<{ handled: true; value: T } | { handled: false }> {
    switch (command) {
      case "send_notification": {
        const title = String(args?.title ?? "")
        const body = typeof args?.body === "string" ? args.body : undefined
        await this.bridge.notification?.send(title, body)
        return { handled: true, value: null as T }
      }

      case "open_logs_dir": {
        await this.bridge.opener?.openLogsDir()
        return { handled: true, value: null as T }
      }

      case "update_appearance_mode": {
        const rawMode =
          typeof args?.mode === "string"
            ? args.mode
            : typeof args?.theme === "string"
              ? args.theme
              : "system"
        const normalized: "light" | "dark" | "system" =
          rawMode === "light" || rawMode === "dark" ? rawMode : "system"
        if (this.bridge.window?.setThemeSource) {
          await this.bridge.window.setThemeSource(normalized)
        }
        return { handled: true, value: null as T }
      }

      case "update_traffic_light_position": {
        const hasCoords =
          typeof args?.x === "number" && typeof args?.y === "number"
        const x = hasCoords ? (args!.x as number) : 14
        const y = hasCoords
          ? (args!.y as number)
          : Math.round(21 * (Number(args?.zoom ?? 100) / 100))
        await this.bridge.window?.setTrafficLightPosition(x, y)
        return { handled: true, value: null as T }
      }

      case "set_tray_locale": {
        await this.bridge.window?.setTrayLocale(String(args?.locale ?? ""))
        return { handled: true, value: null as T }
      }

      case "start_file_drag": {
        const paths = Array.isArray(args?.paths)
          ? args.paths.filter((p): p is string => typeof p === "string")
          : typeof args?.path === "string"
            ? [args.path]
            : []
        const iconPath =
          typeof args?.iconPath === "string" ? args.iconPath : undefined
        if (paths.length > 0) {
          await this.bridge.fileDrag?.startDrag(paths, iconPath)
        }
        return { handled: true, value: null as T }
      }

      case "clipboard_read_files": {
        const paths = (await this.bridge.fileClipboard?.readFiles()) ?? []
        return { handled: true, value: mapClipboardPaths(paths) as T }
      }

      case "clipboard_write_files": {
        const paths = Array.isArray(args?.paths)
          ? args.paths.filter((p): p is string => typeof p === "string")
          : []
        await this.bridge.fileClipboard?.writeFiles(paths)
        return { handled: true, value: null as T }
      }

      case "browser_action": {
        const inner = (
          args?.args && typeof args.args === "object" ? args.args : (args ?? {})
        ) as Record<string, unknown>
        const action = typeof inner.action === "string" ? inner.action : ""
        const payload: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(inner)) {
          if (k !== "action") payload[k] = v
        }
        if (typeof this.bridge.browser?.action !== "function") {
          throw new Error("Builtin browser is unavailable")
        }
        const result = await this.bridge.browser.action(action, payload)
        return { handled: true, value: result as T }
      }

      case "app_update_state": {
        const state = await this.bridge.update?.getState()
        return {
          handled: true,
          value: mapDesktopUpdateState(state, ++this.updateSeq) as T,
        }
      }

      case "app_update_check": {
        const state = await this.bridge.update?.check()
        return {
          handled: true,
          value: mapDesktopUpdateState(state, ++this.updateSeq) as T,
        }
      }

      case "perform_app_update":
      case "app_update_perform": {
        await this.bridge.update?.perform()
        const state = await this.bridge.update?.getState()
        return {
          handled: true,
          value: mapDesktopUpdateState(state, ++this.updateSeq) as T,
        }
      }

      case "restart_app":
      case "app_update_restart": {
        const restarting =
          typeof this.bridge.update?.restart === "function"
            ? await this.bridge.update.restart()
            : await this.bridge.relaunch()
        return { handled: true, value: restarting as T }
      }

      default:
        return { handled: false }
    }
  }

  async call<T>(
    command: string,
    args?: Record<string, unknown>,
    options?: CallOptions
  ): Promise<T> {
    const desktop = await this.callDesktopCommand<T>(command, args)
    if (desktop.handled) {
      return desktop.value
    }
    return this.session.call<T>(
      command,
      args ?? {},
      undefined,
      options?.signal,
      options?.onCall
    )
  }

  async callRaw<T>(
    command: string,
    body: Uint8Array,
    headers: Record<string, string>
  ): Promise<T> {
    return this.session.call<T>(command, body, headers)
  }

  async subscribe<T>(
    event: string,
    handler: (payload: T) => void
  ): Promise<UnsubscribeFn> {
    let set = this.listeners.get(event)
    const isNewEvent = !set
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    const wrapped = handler as (payload: unknown) => void
    set.add(wrapped)
    if (isNewEvent) {
      this.session.setEvents([...this.listeners.keys()])
    }

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.listeners.get(event)
      if (!current) return
      current.delete(wrapped)
      if (current.size === 0) {
        this.listeners.delete(event)
        this.session.setEvents([...this.listeners.keys()])
      }
    }
  }

  isDesktop(): boolean {
    return true
  }

  destroy(): void {
    for (const cleanup of this.cleanupFns.splice(0)) {
      cleanup()
    }
    this.listeners.clear()
    this.terminalChannels.clear()
    this.session.dispose()
  }
}

export function isTerminalChannelCapable(
  transport: Transport
): transport is Transport & {
  registerTerminalChannel: ElectronTransport["registerTerminalChannel"]
} {
  return (
    typeof (transport as Partial<ElectronTransport>).registerTerminalChannel ===
    "function"
  )
}
