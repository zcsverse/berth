export type TransportEnvironment = "tauri" | "electron" | "unsupported"

/** 文件对话框选项（与 electron/contracts.d.ts 对齐） */
export interface OpenDialogOptions {
  title?: string
  defaultPath?: string
  directory?: boolean
  multiple?: boolean
  filters?: Array<{ name: string; extensions: string[] }>
}

export interface SaveDialogOptions {
  title?: string
  defaultPath?: string
  filters?: Array<{ name: string; extensions: string[] }>
}

export interface ConfirmDialogOptions {
  title?: string
  message: string
  okLabel?: string
  cancelLabel?: string
}

/** 文件拖入事件负载（替代 Tauri getCurrentWebview().onDragDropEvent） */
export interface FileDropEventPayload {
  type: "enter" | "over" | "drop" | "leave"
  paths: string[]
  position?: { x: number; y: number }
}

/** 自动更新状态（与 electron/contracts.d.ts 对齐） */
export interface DesktopUpdateState {
  status:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "downloaded"
    | "error"
  version?: string
  progress?: number
  error?: string
}

/** Preload 仅向可信主页面暴露的 window.berthDesktop（与 electron/contracts.d.ts 对齐） */
export interface BerthDesktopBridge {
  readonly isDesktop: true
  readonly hostBaseUrl: string
  readonly platform?: "darwin" | "linux" | "win32"

  reloadWindow: () => Promise<void>
  getVersion: () => Promise<string>
  exit: (code?: number) => Promise<void>
  relaunch?: () => Promise<void>

  window?: {
    show: () => Promise<void>
    hide: () => Promise<void>
    minimize: () => Promise<void>
    toggleMaximize: () => Promise<boolean>
    isMaximized: () => Promise<boolean>
    isVisible: () => Promise<boolean>
    isFocused: () => Promise<boolean>
    setTitle: (title: string) => Promise<void>
    startDragging: () => Promise<void>
    startResizeDragging: (direction: string) => Promise<void>
    setAlwaysOnTop: (alwaysOnTop: boolean) => Promise<void>
    setTrafficLightPosition: (x: number, y: number) => Promise<void>
    setThemeSource?: (mode: "light" | "dark" | "system") => Promise<void>
    setTrayLocale: (locale: string) => Promise<void>
    onStateChange: (
      handler: (state: {
        maximized?: boolean
        focused?: boolean
        visible?: boolean
      }) => void
    ) => () => void
  }

  opener?: {
    openUrl: (url: string) => Promise<void>
    openPath: (path: string) => Promise<void>
    revealItemInDir: (path: string) => Promise<void>
    openLogsDir: () => Promise<void>
  }

  dialog?: {
    open: (options?: OpenDialogOptions) => Promise<string | string[] | null>
    save: (options?: SaveDialogOptions) => Promise<string | null>
    confirm: (options: ConfirmDialogOptions) => Promise<boolean>
  }

  fileDrag?: {
    startDrag: (paths: string[], iconPath?: string) => Promise<void>
    onFileDrop: (handler: (payload: FileDropEventPayload) => void) => () => void
  }

  fileClipboard?: {
    readFiles: () => Promise<string[]>
    writeFiles: (paths: string[]) => Promise<void>
  }

  notification?: {
    send: (title: string, body?: string) => Promise<void>
  }

  update?: {
    getState: () => Promise<DesktopUpdateState>
    check: () => Promise<DesktopUpdateState>
    perform: () => Promise<void>
    restart: () => Promise<void>
  }

  browser?: {
    isAvailable: () => Promise<boolean>
    action: (
      action: string,
      payload?: Record<string, unknown>
    ) => Promise<unknown>
    onEvent: (handler: (event: string, payload: unknown) => void) => () => void
  }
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

export function detectEnvironment(): TransportEnvironment {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return "tauri"
  }
  if (getElectronDesktopBridge() !== null) {
    return "electron"
  }
  return "unsupported"
}

/** 是否运行在 Electron 桌面薄壳内（无 `__TAURI_INTERNALS__`）。 */
export function isElectronDesktop(): boolean {
  return detectEnvironment() === "electron"
}

/** 经 tailnet 用浏览器打开（宿主注入的 shim 打的标记）：链路慢，后台轮询要放缓。 */
export function isRemoteBrowser(): boolean {
  return typeof window !== "undefined" && "__BERTH_REMOTE__" in window
}

/** 连接的宿主是无头模式（`berth serve` / `berth-gui --headless`），不具备桌面更新器、托盘与窗口能力。 */
export function isHeadlessHost(): boolean {
  return (
    typeof window !== "undefined" &&
    (window as { __BERTH_HOST_HEADLESS__?: boolean })
      .__BERTH_HOST_HEADLESS__ === true
  )
}

export function assertTauriEnvironment(): void {
  const env = detectEnvironment()
  if (env !== "tauri" && env !== "electron") {
    throw new Error(
      "Berth requires the desktop app runtime. Browser/web mode is no longer supported."
    )
  }
}
