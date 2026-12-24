import type {
  BerthDesktopBridge,
  ConfirmDialogOptions,
  DesktopUpdateState,
  FileDropEventPayload,
  HostChangedPayload,
  OpenDialogOptions,
  PowerEventPayload,
  PowerEventType,
  SaveDialogOptions,
} from "../../../electron/contracts"

export type {
  BerthDesktopBridge,
  ConfirmDialogOptions,
  DesktopUpdateState,
  FileDropEventPayload,
  HostChangedPayload,
  OpenDialogOptions,
  PowerEventPayload,
  PowerEventType,
  SaveDialogOptions,
}

export type TransportEnvironment = "remote" | "electron" | "unsupported"

/** 远程浏览器链路状态（唯一权威源在 `remote/shim.js`）。 */
export interface RemoteConnectionStatus {
  offline: boolean
  stalledMs: number
}

/** 远程浏览器模式下由宿主 `remote/shim.js` 注入的 `window.__BERTH_REMOTE__` 桥接对象。 */
export interface BerthRemoteBridge {
  readonly isRemote: true
  invoke: <T>(
    command: string,
    payload?: Record<string, unknown> | Uint8Array,
    options?: {
      headers?: Record<string, string>
      signal?: AbortSignal
      onCall?: (id: string) => void
    }
  ) => Promise<T>
  subscribe: <T>(event: string, handler: (payload: T) => void) => () => void
  registerTerminalChannel: (
    handler: (packet: { index: number; message: ArrayBuffer }) => void
  ) => {
    channelId: number
    ref: string
    dispose: () => void
  }
  deliverTerminalChannel: (
    channelId: number,
    packet: { index: number; message: ArrayBuffer }
  ) => void
  isTerminalChannelAlive: (channelId: number) => boolean
  subscribeConnectionStatus?: (
    handler: (status: RemoteConnectionStatus) => void
  ) => () => void
  claimConnectionStatusHost?: () => () => void
  retryConnection?: () => void
}

export function getElectronDesktopBridge(): BerthDesktopBridge | null {
  if (typeof window === "undefined") return null
  const bridge = (window as { berthDesktop?: BerthDesktopBridge }).berthDesktop
  if (
    bridge &&
    bridge.isDesktop === true &&
    typeof bridge.hostBaseUrl === "string" &&
    bridge.hostBaseUrl.length > 0
  ) {
    return bridge
  }
  return null
}

export function getRemoteBrowserBridge(): BerthRemoteBridge | null {
  if (typeof window === "undefined") return null
  const bridge = (window as { __BERTH_REMOTE__?: unknown }).__BERTH_REMOTE__
  if (
    bridge &&
    typeof bridge === "object" &&
    (bridge as Partial<BerthRemoteBridge>).isRemote === true &&
    typeof (bridge as Partial<BerthRemoteBridge>).invoke === "function"
  ) {
    return bridge as BerthRemoteBridge
  }
  return null
}

export function detectEnvironment(): TransportEnvironment {
  if (getRemoteBrowserBridge() !== null) {
    return "remote"
  }
  if (getElectronDesktopBridge() !== null) {
    return "electron"
  }
  return "unsupported"
}

/** 经 tailnet 用浏览器打开（宿主注入的 shim 暴露 `window.__BERTH_REMOTE__`）：链路慢，后台轮询要放缓。 */
export function isRemoteBrowser(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean((window as { __BERTH_REMOTE__?: unknown }).__BERTH_REMOTE__)
  )
}

/** 有 Berth 宿主后端：本机 Electron 桌面与远程浏览器（宿主注入的 shim）都为真。 */
export function isDesktop(): boolean {
  const env = detectEnvironment()
  return env === "electron" || env === "remote"
}

/**
 * 本机 Electron 桌面窗口（排除远程浏览器）。系统文件框、在文件管理器中显示、窗口控制、重启等
 * 只能开在宿主桌面上：这类入口按它分流到浏览器替代或不显示。
 */
export function isLocalDesktop(): boolean {
  return !isRemoteBrowser() && detectEnvironment() === "electron"
}

/** 连接的宿主是无头模式（`berth serve` / `berth-desktop-host --headless`），不具备桌面更新器、托盘与窗口能力。 */
export function isHeadlessHost(): boolean {
  return (
    typeof window !== "undefined" &&
    (window as { __BERTH_HOST_HEADLESS__?: boolean })
      .__BERTH_HOST_HEADLESS__ === true
  )
}

/** 断言当前运行在受支持的宿主环境（本地 Electron 桌面或远程浏览器）。 */
export function assertBackendHostEnvironment(): void {
  if (!isDesktop()) {
    throw new Error(
      "Berth requires the desktop app runtime. Browser/web mode is no longer supported."
    )
  }
}
