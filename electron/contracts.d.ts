/**
 * G2 冻结契约（Single Source of Truth）：
 * Agent A（Rust 宿主）、Agent B（Electron Main）、Agent C（前端解耦）、Agent D（内置浏览器）
 * 严格遵循以下接口，任何字段变更须先更新本文件并通知关联线。
 */

import type { BrowserPageCommands } from "./browser-src/shared/browser/page/browser-page-commands"
import type { BrowserPasswordsCommands } from "./browser-src/shared/browser/passwords/browser-passwords-types"

/** 契约 1：berth-desktop-host 启动就绪后写往 stdout 的单行握手 JSON */
export interface HostHandshake {
  protocol: 1
  hostVersion: string
  port: number
  bootstrapToken: string
  /** DesktopRPC 专用鉴权凭证，仅供 Electron Main 进程建连，严禁下发给任何 Renderer */
  rpcToken: string
  /** 本地桌面插件资源（/__berth/plugin/<token>/...）只读访问令牌，与 session/rpc 严格隔离 */
  pluginToken?: string
  pid: number
  /** 宿主实际日志目录（Rust `paths::berth_logs_root`）；Electron 不自行推导日志路径 */
  logsDir: string
}

/** 契约 5：Rust Host <-> Electron Main 双向受控通道（ws://127.0.0.1:<port>/__berth/desktop-rpc） */
export type DesktopRpcCaller = "main" | "cli" | "remote" | "plugin"

export interface DesktopRpcRequest {
  type: "request"
  id: string
  caller: DesktopRpcCaller
  method:
    | "window.isVisible"
    | "window.show"
    /** 把主窗口画面写成 `params.path`（宿主给的新文件）的 PNG；隐藏或最小化时报 UNAVAILABLE。 */
    | "window.capture"
    | "browser.action"
    | "browser.streamStart"
    | "browser.streamStop"
    | "desktop.openPath"
    | "desktop.openUrl"
  params: Record<string, unknown>
  timeoutMs?: number
}

export interface DesktopRpcResponse {
  type: "response"
  id: string
  ok: boolean
  result?: unknown
  error?: {
    code:
      | "UNAVAILABLE"
      | "UNAUTHORIZED"
      | "INVALID_PARAMS"
      | "TIMEOUT"
      | "INTERNAL"
    message: string
  }
}

export interface DesktopRpcStreamFrame {
  type: "stream"
  id: string
  /** Base64 编码帧数据或 JSON 负载 */
  payload: unknown
  done?: boolean
}

export interface DesktopRpcCancel {
  type: "cancel"
  id: string
}

export type DesktopRpcMessage =
  | DesktopRpcRequest
  | DesktopRpcResponse
  | DesktopRpcStreamFrame
  | DesktopRpcCancel

/** 文件对话框选项 */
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

/** 系统电源事件负载（由 Electron powerMonitor 推送） */
export type PowerEventType = "suspend" | "resume" | "unlock-screen"

export interface PowerEventPayload {
  type: PowerEventType
}

/** 宿主热替换/重启后的连接信息变更负载（绝不含 sessionToken / rpcToken） */
export interface HostChangedPayload {
  hostBaseUrl: string
  pluginToken: string
}

/** 自动更新状态（与前端 AppUpdateState 对齐） */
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

/** 契约 2：Preload 仅向可信主页面暴露的 window.berthDesktop（DesktopPlatform） */
export interface BerthDesktopBridge {
  readonly isDesktop: true
  readonly hostBaseUrl: string
  readonly pluginToken: string
  readonly platform: "darwin" | "linux" | "win32"

  // 应用与窗口生命周期
  reloadWindow: () => Promise<void>
  getVersion: () => Promise<string>
  exit: (code?: number) => Promise<void>
  /** 有未保存内容且用户取消时返回 false，应用不重启。 */
  relaunch: () => Promise<boolean>
  onPowerEvent: (handler: (payload: PowerEventPayload) => void) => () => void
  /** 宿主当前地址；热替换后会变，`hostBaseUrl` 只是 preload 时的快照。 */
  getHostBaseUrl: () => string
  getPluginToken: () => string
  onHostChanged: (handler: (payload: HostChangedPayload) => void) => () => void

  // 窗口控制（替代 windows.rs + @tauri-apps/api/window）
  window: {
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
    setThemeSource: (mode: "light" | "dark" | "system") => Promise<void>
    setTrayLocale: (locale: string) => Promise<void>
    onStateChange: (
      handler: (state: {
        maximized?: boolean
        focused?: boolean
        visible?: boolean
      }) => void
    ) => () => void
  }

  // 系统打开与对话框（替代 src/lib/platform.ts）
  opener: {
    openUrl: (url: string) => Promise<void>
    openPath: (path: string) => Promise<void>
    revealItemInDir: (path: string) => Promise<void>
    openLogsDir: () => Promise<void>
  }
  dialog: {
    open: (options?: OpenDialogOptions) => Promise<string | string[] | null>
    save: (options?: SaveDialogOptions) => Promise<string | null>
    confirm: (options: ConfirmDialogOptions) => Promise<boolean>
  }

  // 文件拖拽与剪贴板（替代 file_drag.rs、file_clipboard.rs 与 3 处拖入监听）
  fileDrag: {
    startDrag: (paths: string[], iconPath?: string) => Promise<void>
    onFileDrop: (handler: (payload: FileDropEventPayload) => void) => () => void
  }
  fileClipboard: {
    readFiles: () => Promise<string[]>
    writeFiles: (paths: string[]) => Promise<void>
  }

  // 系统通知（替代 notification.rs）
  notification: {
    send: (title: string, body?: string) => Promise<void>
  }

  // 自动更新（替代 app_update.rs / updater.ts）
  update: {
    getState: () => Promise<DesktopUpdateState>
    check: () => Promise<DesktopUpdateState>
    perform: () => Promise<void>
    /** 有未保存内容且用户取消时返回 false，应用不重启。 */
    restart: () => Promise<boolean>
  }

  // 内置浏览器（G3 未就绪时返回 unavailable；G4 由 browser-manager.cjs 完整实现）
  browser: {
    isAvailable: () => Promise<boolean>
    action: (
      action: string,
      payload?: Record<string, unknown>
    ) => Promise<unknown>
    /** 密码管理；只有主界面能调，Agent / 远程的 `action` 通道碰不到。 */
    passwords: <K extends keyof BrowserPasswordsCommands>(
      command: K,
      args: Parameters<BrowserPasswordsCommands[K]>[0]
    ) => Promise<ReturnType<BrowserPasswordsCommands[K]>>
    /** 回答网页的提问、管理网站权限；同样只有主界面能调。 */
    page: <K extends keyof BrowserPageCommands>(
      command: K,
      args: Parameters<BrowserPageCommands[K]>[0]
    ) => Promise<ReturnType<BrowserPageCommands[K]>>
    onEvent: (handler: (event: string, payload: unknown) => void) => () => void
  }
}

/**
 * 内置浏览器 `snapshot` 与 `fetch_rendered` action 返回结果。
 * 编号（`e12`、`f1:e3`）是 click / fill / press_key / scroll / upload_file / screenshot 的 `selector`，写作 `@e12`；
 * 同一标签里不重复使用，元素变了就报错要求重新 snapshot。
 */
export interface BrowserPageSnapshot {
  url: string
  title: string
  text: string
  links: { text: string; href: string }[]
  inputs: {
    tag: string
    type: string
    name: string
    placeholder: string
    ariaLabel: string
  }[]
  elements: BrowserPageElement[]
  /** 看得见的 iframe，嵌套的也在这一层。 */
  frames?: (Omit<BrowserPageSnapshot, "links" | "frames"> & { id: string })[]
  /** 传 `structure: true` 才有；宿主据此写成文字版（`berth-core/src/reading/web.rs`），再以 `view` 给调用方。 */
  structure?:
    | {
        /** 按先后排好，`depth` 是层级。 */
        nodes: { depth: number; role?: string; name: string; ref?: string }[]
        articles: { frame: string; url: string; markdown: string }[]
        media: {
          kind: "video" | "audio"
          ref?: string
          title: string
          duration: number | null
          live: boolean
          position: number
          paused: boolean
          subtitles: { name: string; cues: [number, string][] } | null
          otherSubtitles: string[]
        }[]
        selection: string
        hidden: number
        loading: boolean
        unread: string[]
      }
    /** 标签里是 PDF：原文件存进宿主给的 `fileDir`，取不到就说明原因。 */
    | { pdf: { path: string } | { error: string } }
}

export interface BrowserPageElement {
  ref: string
  role: string
  text?: string
  value?: string
  placeholder?: string
  href?: string
  disabled?: true
}

/** 内置浏览器正文提取图片项 */
export interface BrowserArticleImage {
  src: string
  alt: string
  caption?: string
}

/** 内置浏览器正文提取轻量目录项（H1-H3，最多 40 项） */
export interface BrowserArticleOutlineItem {
  label: string
  level: number
  line: number
}

/** 内置浏览器 `extract_article` action 返回结果 */
export interface BrowserExtractedArticle {
  tabId: string
  url: string
  canonicalUrl: string | null
  navigationRevision: number
  title: string
  author: string | null
  published: string | null
  siteName: string | null
  capturedAt: string
  markdown: string
  cleanHtml?: string
  images: BrowserArticleImage[]
  outline: BrowserArticleOutlineItem[]
  selection: string | null
  textLength: number
}

/** 内置浏览器 `fetch_image` action 返回结果 */
export type BrowserFetchImageResult =
  | {
      ok: true
      contentType: string
      base64?: string
      /** 当调用方启用 allowTempFile / preferTempFile 且图片落盘时返回临时文件路径（0600 权限，调用方负责读取并删除） */
      tempPath?: string
      byteLength: number
      finalUrl?: string
    }
  | {
      ok: false
      error: string
    }

/** Agent D 导出给 Agent B 的内置浏览器插槽接口（electron/browser-manager.cjs） */
export interface BrowserManagerApi {
  isAvailable(): boolean
  handleAction(
    action: string,
    payload: Record<string, unknown>,
    caller?: DesktopRpcCaller
  ): Promise<unknown>
  startStream(
    streamId: string,
    params: Record<string, unknown>,
    sendFrame: (payload: unknown, done?: boolean) => void,
    options?: {
      isBackpressured?: (thresholdBytes?: number) => boolean
    }
  ): Promise<void>
  stopStream(streamId: string): Promise<void>
  /** 网页与标签互查；网页没接上时是 null。 */
  tabIdOf(webContentsId: number): string | null
  webContentsIdOf(tabId: string): number | null
  /** 正在替远程向该网页发按键（区别于本机用户自己按的）。 */
  isInjectingInput(webContents: unknown): boolean
  /** 只有 http(s)，且不是 Berth 自己的界面。 */
  isUrlAllowed(url: string): boolean
  /** 接管网页开出的独立小窗口（右键菜单）。 */
  attachPopup(webContents: unknown): void
  dispose(): void
}
