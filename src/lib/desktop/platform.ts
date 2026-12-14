/**
 * 统一桌面平台适配层（DesktopPlatform）：
 * 封装 Electron 桌面壳（window.berthDesktop）与远程 Web 模式之间的差异，
 * 避免业务组件直接依赖宿主实现细节。
 */

import { useEffect, useState } from "react"
import {
  detectEnvironment,
  getElectronDesktopBridge,
  isRemoteBrowser,
  type BerthDesktopBridge,
  type FileDropEventPayload,
} from "@/lib/transport/detect"

export type {
  BerthDesktopBridge,
  ConfirmDialogOptions,
  DesktopUpdateState,
  FileDropEventPayload,
  OpenDialogOptions,
  SaveDialogOptions,
} from "@/lib/transport/detect"

/** 前端纯本地事件总线使用的 CustomEvent 名称（Electron / Web 模式）。 */
export const LOCAL_APP_EVENT_CHANNEL = "berth:app-event"

export interface LocalAppEventDetail {
  event: string
  payload: unknown
}

/** 当前是否运行在 Tauri 桌面壳中。 */
export function isTauriApp(): boolean {
  return detectEnvironment() === "tauri"
}

/** 当前是否运行在 Electron 桌面壳中。 */
export function isElectronApp(): boolean {
  return detectEnvironment() === "electron"
}

/** 当前是否运行在桌面壳（Tauri 或 Electron）中（排除注入了 shim 的远程浏览器）。 */
export function isDesktopApp(): boolean {
  if (isRemoteBrowser()) return false
  const env = detectEnvironment()
  return env === "tauri" || env === "electron"
}

/** 安全获取 Electron Preload 暴露的 `window.berthDesktop` 桥接对象。 */
export function getElectronBridge(): BerthDesktopBridge | null {
  return isElectronApp() ? getElectronDesktopBridge() : null
}

/** 统一窗口控制句柄（屏蔽 Tauri Window 与 Electron bridge.window 差异）。 */
export interface DesktopWindowHandle {
  label: string
  show(): Promise<void>
  hide(): Promise<void>
  close(): Promise<void>
  minimize(): Promise<void>
  toggleMaximize(): Promise<void>
  isMaximized(): Promise<boolean>
  isResizable(): Promise<boolean>
  setTitle(title: string): Promise<void>
  startDragging(): Promise<void>
  startResizeDragging(direction: string): Promise<void>
  setAlwaysOnTop(alwaysOnTop: boolean): Promise<void>
  onResized(handler: () => void): Promise<() => void>
}

/** 将 Electron `bridge.window` 包装为与 Tauri `Window` 兼容的控制句柄。 */
export function createElectronWindowHandle(
  bridge: BerthDesktopBridge
): DesktopWindowHandle {
  const win = bridge.window
  return {
    label: "main",
    async show() {
      await win?.show()
    },
    async hide() {
      await win?.hide()
    },
    async close() {
      // 优先走浏览器 window.close() 触发 Electron BrowserWindow 的 close 守卫（托盘隐藏 / 脏标签确认）。
      if (typeof window !== "undefined" && typeof window.close === "function") {
        window.close()
        return
      }
      await win?.hide()
    },
    async minimize() {
      await win?.minimize()
    },
    async toggleMaximize() {
      await win?.toggleMaximize()
    },
    async isMaximized() {
      return (await win?.isMaximized()) ?? false
    },
    async isResizable() {
      return true
    },
    async setTitle(title: string) {
      await win?.setTitle(title)
    },
    async startDragging() {
      await win?.startDragging()
    },
    async startResizeDragging(direction: string) {
      await win?.startResizeDragging(direction)
    },
    async setAlwaysOnTop(alwaysOnTop: boolean) {
      await win?.setAlwaysOnTop(alwaysOnTop)
    },
    async onResized(handler: () => void) {
      const offState = win?.onStateChange?.(() => handler()) ?? null
      const onDomResize = () => handler()
      if (typeof window !== "undefined") {
        window.addEventListener("resize", onDomResize)
      }
      return () => {
        offState?.()
        if (typeof window !== "undefined") {
          window.removeEventListener("resize", onDomResize)
        }
      }
    },
  }
}

/** 获取当前桌面窗口句柄（Electron 走 window.berthDesktop.window，非桌面端返回 null）。 */
export async function getDesktopWindow(): Promise<DesktopWindowHandle | null> {
  const electronBridge = getElectronBridge()
  if (electronBridge) {
    return createElectronWindowHandle(electronBridge)
  }
  return null
}

/** 退出桌面应用（Electron 走 window.berthDesktop.exit，非桌面端安全忽略）。 */
export async function exitApp(code = 0): Promise<void> {
  const electronBridge = getElectronBridge()
  if (electronBridge) {
    await electronBridge.exit(code)
  }
}

/**
 * 订阅桌面文件拖入事件（Electron 走 `fileDrag.onFileDrop`，非桌面端返回空清理函数）。
 * 返回同步清理函数。
 */
export function subscribeDesktopFileDrop(
  handler: (payload: FileDropEventPayload) => void
): () => void {
  const electronBridge = getElectronBridge()
  if (electronBridge?.fileDrag?.onFileDrop) {
    return electronBridge.fileDrag.onFileDrop(handler)
  }
  return () => {}
}

/**
 * 前端事件广播：
 * 经 `window` CustomEvent 派发，由 `ElectronTransport` 或 `subscribeLocalAppEvent` 接收。
 */
export async function emitAppEvent(
  event: string,
  payload?: unknown
): Promise<void> {
  if (typeof window === "undefined") return
  window.dispatchEvent(
    new CustomEvent<LocalAppEventDetail>(LOCAL_APP_EVENT_CHANNEL, {
      detail: { event, payload },
    })
  )
}

/** 订阅同窗口前端广播事件（配合 `emitAppEvent` 在 Electron / Web 模式下工作）。 */
export function subscribeLocalAppEvent(
  handler: (detail: LocalAppEventDetail) => void
): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = (raw: Event) => {
    const detail = (raw as CustomEvent<LocalAppEventDetail>).detail
    if (!detail || typeof detail.event !== "string") return
    handler(detail)
  }
  window.addEventListener(LOCAL_APP_EVENT_CHANNEL, listener)
  return () => {
    window.removeEventListener(LOCAL_APP_EVENT_CHANNEL, listener)
  }
}

// ─── 内置浏览器可用性探测（Q1 决策）────────────────────────────────────────

let cachedElectronBrowserAvailable: boolean | null = null
let cachedElectronBridgeRef: BerthDesktopBridge | null = null

/** 仅测试用：重置内置浏览器可用性缓存。 */
export function resetBuiltinBrowserAvailabilityCache(): void {
  cachedElectronBrowserAvailable = null
  cachedElectronBridgeRef = null
}

/**
 * 探测当前运行环境是否可用内置浏览器（Q1 决策）：
 * - 远程浏览器：不可用（false）；
 * - Electron 桌面壳：调用 `window.berthDesktop.browser.isAvailable()`，不可用时返回 false；
 * - Tauri 桌面壳：可用（true）。
 */
export async function isBuiltinBrowserAvailable(): Promise<boolean> {
  if (isRemoteBrowser()) return false
  const electronBridge = getElectronBridge()
  if (electronBridge) {
    if (
      cachedElectronBridgeRef === electronBridge &&
      cachedElectronBrowserAvailable !== null
    ) {
      return cachedElectronBrowserAvailable
    }
    cachedElectronBridgeRef = electronBridge
    if (typeof electronBridge.browser?.isAvailable !== "function") {
      cachedElectronBrowserAvailable = false
      return false
    }
    try {
      const available = Boolean(await electronBridge.browser.isAvailable())
      cachedElectronBrowserAvailable = available
      return available
    } catch {
      cachedElectronBrowserAvailable = false
      return false
    }
  }
  return isTauriApp()
}

/** React Hook：同步读取内置浏览器是否可用（Electron 首次异步探测完成前保守返回 false，防止死入口）。 */
export function useBuiltinBrowserAvailable(): boolean {
  const [available, setAvailable] = useState<boolean>(() => {
    if (isRemoteBrowser()) return false
    const electronBridge = getElectronBridge()
    if (electronBridge) {
      return cachedElectronBridgeRef === electronBridge &&
        cachedElectronBrowserAvailable !== null
        ? cachedElectronBrowserAvailable
        : false
    }
    return isTauriApp()
  })

  useEffect(() => {
    let cancelled = false
    void isBuiltinBrowserAvailable().then((result) => {
      if (!cancelled) setAvailable(result)
    })
    return () => {
      cancelled = true
    }
  }, [])

  return available
}
