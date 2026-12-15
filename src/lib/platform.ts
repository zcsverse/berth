import { isDesktop, isLocalDesktop, getTransport } from "./transport"
import type { UnsubscribeFn } from "./transport/types"
import {
  getCurrentWindow,
  getElectronBridge,
  isBuiltinBrowserAvailable,
} from "./desktop/platform"

/**
 * Platform-aware API wrappers for the desktop-only product.
 * 运行环境判断只有两个：`isDesktop`（有宿主后端，含远程浏览器）与 `isLocalDesktop`（本机 Electron 窗口），定义见 `transport/detect.ts`。
 */

export { getCurrentWindow, isDesktop, isLocalDesktop }

/**
 * Subscribe to backend events via transport.
 */
export async function subscribe<T>(
  event: string,
  handler: (payload: T) => void
): Promise<UnsubscribeFn> {
  return getTransport().subscribe(event, handler)
}

/**
 * 使用系统默认浏览器 / 外部应用打开 URL。
 */
export async function openExternalUrl(url: string): Promise<void> {
  const electronBridge = getElectronBridge()
  if (electronBridge?.opener?.openUrl) {
    await electronBridge.opener.openUrl(url)
    return
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(url, "_blank")
  }
}

/**
 * 打开 URL：本机桌面端对 `http(s)://` 默认在 Berth 内置浏览器 Tab 打开；
 * 显式传 `{ external: true }`、非网页协议（如 `mailto:`）、内置浏览器不可用或远程浏览器下退回系统浏览器。
 */
export async function openUrl(
  url: string,
  options?: { external?: boolean }
): Promise<void> {
  if (!options?.external && isLocalDesktop() && /^https?:\/\//i.test(url)) {
    if (!(await isBuiltinBrowserAvailable())) {
      await openExternalUrl(url)
      return
    }
    const { openBrowserTab } =
      await import("@/components/browser/browser-actions")
    openBrowserTab(url)
    return
  }
  await openExternalUrl(url)
}

/**
 * Open a path in the system file manager.
 */
export async function openPath(path: string): Promise<void> {
  if (!isDesktop()) return
  const electronBridge = getElectronBridge()
  if (electronBridge?.opener?.openPath) {
    await electronBridge.opener.openPath(path)
  }
}

/**
 * Reveal a file/directory in the system file manager.
 */
export async function revealItemInDir(path: string): Promise<void> {
  if (!isDesktop()) return
  const electronBridge = getElectronBridge()
  if (electronBridge?.opener?.revealItemInDir) {
    await electronBridge.opener.revealItemInDir(path)
  }
}

/** 系统剪贴板里的文件（别的应用复制的也算）；不是桌面端或没有文件时为空。 */
export async function readClipboardFiles(): Promise<
  { absPath: string; name: string; kind: "file" | "dir" }[]
> {
  if (!isDesktop()) return []
  return getTransport().call("clipboard_read_files", {})
}

/** 把本机文件写进系统剪贴板，文件管理器能粘贴。 */
export async function writeClipboardFiles(paths: string[]): Promise<void> {
  if (!isDesktop()) return
  await getTransport().call("clipboard_write_files", { paths })
}

/** 把本机文件作为系统拖动发起（可拖到文件管理器），拖动结束后返回。需要鼠标还按着。 */
export async function startFileDrag(
  path: string,
  imagePngDataUrl: string
): Promise<void> {
  if (!isDesktop()) return
  await getTransport().call("start_file_drag", {
    path,
    imagePng: imagePngDataUrl.split(",")[1],
  })
}

/**
 * Open a native file/directory dialog.
 */
export async function openFileDialog(options?: {
  directory?: boolean
  multiple?: boolean
  title?: string
  defaultPath?: string
  filters?: { name: string; extensions: string[] }[]
}): Promise<string | string[] | null> {
  if (!isDesktop()) return null
  const electronBridge = getElectronBridge()
  if (electronBridge?.dialog?.open) {
    return electronBridge.dialog.open(options ?? {})
  }
  return null
}

/** Native save dialog; returns the chosen path or null (cancelled / web). */
export async function saveFileDialog(options?: {
  title?: string
  defaultPath?: string
  filters?: { name: string; extensions: string[] }[]
}): Promise<string | null> {
  if (!isDesktop()) return null
  const electronBridge = getElectronBridge()
  if (electronBridge?.dialog?.save) {
    return electronBridge.dialog.save(options ?? {})
  }
  return null
}

/** 通过当前平台实现显示确认对话框。 */
export async function confirmDialog(message: string): Promise<boolean> {
  const electronBridge = getElectronBridge()
  if (electronBridge?.dialog?.confirm) {
    return electronBridge.dialog.confirm({ message })
  }
  if (typeof window !== "undefined" && typeof window.confirm === "function") {
    return window.confirm(message)
  }
  return false
}
