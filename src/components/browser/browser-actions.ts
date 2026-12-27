"use client"

import { isLocalDesktop, subscribe } from "@/lib/platform"
import { isBuiltinBrowserAvailable } from "@/lib/desktop/platform"
import { isRemoteBrowser } from "@/lib/transport/detect"
import { BROWSER_TAB_PREFIX } from "@/lib/files/file-workspace-tab"
import { getTransport } from "@/lib/transport"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

const DEFAULT_BROWSER_URL = "https://www.google.com"

let nextBrowserSeq = 1

export interface BrowserActionRequest {
  action:
    | "open"
    | "navigate"
    | "bounds"
    | "back"
    | "forward"
    | "reload"
    | "stop"
    | "nav_state"
    | "devtools"
    | "find"
    | "stop_find"
    | "zoom"
    | "close"
    | "list"
    | "eval"
    | "console"
    | "snapshot"
    | "extract_article"
    | "fetch_image"
    | "click"
    | "fill"
    | "fetch_rendered"
    | "screenshot"
    | "mouse"
    | "input"
    | "theme_selection"
    | "attach_guest"
    | "list_guests"
  tabId?: string
  url?: string
  webContentsId?: number
  x?: number
  y?: number
  width?: number
  height?: number
  visible?: boolean
  /** 桌面摆放序号（`open` / `bounds`），用 `nextPlacementSeq()` 生成。 */
  seq?: number
  js?: string
  selector?: string
  text?: string
  timeoutMs?: number
  kind?: "click" | "wheel"
  deltaX?: number
  deltaY?: number
  key?: string
  quality?: number
  mode?: "toggle" | "open" | "close" | "in" | "out" | "reset" | "get"
  query?: string
  forward?: boolean
  matchCase?: boolean
  findNext?: boolean
  percent?: number
  color?: string
  includeCleanHtml?: boolean
  maxTextChars?: number
  maxBytes?: number
}

export interface BrowserNavState {
  canGoBack: boolean
  canGoForward: boolean
  isLoading: boolean
  url?: string
  navigationRevision?: number
}

export interface BrowserNavStateEvent extends BrowserNavState {
  tabId: string
}

export type BrowserDownloadState = "started" | "completed" | "failed"

export interface BrowserDownloadEvent {
  tabId: string
  id: string
  fileName: string
  path?: string | null
  state: BrowserDownloadState
}

export interface BrowserScreenshotResult {
  dataUrl: string
  width: number
  height: number
  url: string
  title: string
}

export interface BrowserSnapshot {
  url: string
  title: string
  text: string
  links?: { text: string; href: string }[]
  inputs?: {
    tag: string
    type: string
    name: string
    placeholder: string
    ariaLabel: string
  }[]
}

export interface BrowserConsoleEntry {
  level: string
  text: string
  at: number
}

export interface BrowserArticleImage {
  src: string
  alt: string
  caption?: string
}

export interface BrowserArticleOutlineItem {
  label: string
  level: number
  line: number
}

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

export type BrowserFetchImageResult =
  | {
      ok: true
      contentType: string
      base64: string
      byteLength: number
    }
  | {
      ok: false
      error: string
    }

/** 规范化用户输入：支持 `:3000`、`localhost:5173`、裸域名或搜索词。 */
export function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return DEFAULT_BROWSER_URL
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (trimmed.startsWith(":")) return `http://localhost${trimmed}`
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`
  }
  if (!/\s/.test(trimmed) && trimmed.includes(".")) {
    return `https://${trimmed}`
  }
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`
}

/**
 * 地址栏没在编辑时的样子：突出域名，省掉协议。`insecure`：明文传到别的机器上，要提醒；
 * 本机地址不经过网络，不算。不是网页地址时为 null，照原文显示。
 */
export function browserAddressParts(
  raw: string
): { host: string; rest: string; insecure: boolean } | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  const loopback = /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/.test(
    url.hostname
  )
  const rest = url.pathname + url.search + url.hash
  return {
    host: url.host,
    rest: rest === "/" ? "" : rest,
    insecure: url.protocol === "http:" && !loopback,
  }
}

/** 判断一段输入是否看起来像网址或本地端口（用于在 Tab 栏 `+` 输入框直开浏览器）。 */
export function looksLikeBrowserUrl(raw: string): boolean {
  const trimmed = raw.trim()
  return (
    /^https?:\/\//i.test(trimmed) ||
    /^:\d{2,5}(\/.*)?$/.test(trimmed) ||
    /^(localhost|127\.0\.0\.1):\d{2,5}(\/.*)?$/i.test(trimmed)
  )
}

let lastPlacementSeq = 0

/**
 * 桌面摆放序号：后端只接受比已记录更新的摆放，命令并发、乱序到达时以最后一次为准。
 * 以毫秒时间为底，界面重载后也不会小于后端已记录的值。
 */
export function nextPlacementSeq(): number {
  lastPlacementSeq = Math.max(Date.now() * 1000, lastPlacementSeq + 1)
  return lastPlacementSeq
}

export async function browserAction<T = unknown>(
  args: BrowserActionRequest
): Promise<T> {
  return getTransport().call<T>("browser_action", { args })
}

function titleFromUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.host || url
  } catch {
    return url
  }
}

/** 打开通用浏览器 Tab 并切换焦点；`id` 由后端给定（Agent 打开）时，已存在就只激活。 */
export function openBrowserTab(
  rawUrl = "",
  options: { id?: string; title?: string; background?: boolean } = {}
): string {
  const url = normalizeBrowserUrl(rawUrl)
  const id =
    options.id ||
    `${BROWSER_TAB_PREFIX}${Date.now().toString(36)}-${nextBrowserSeq++}`
  const fileStore = useWorkspaceFileStore.getState()
  if (!fileStore.fileTabs.some((tab) => tab.id === id)) {
    fileStore.insertFileTab({
      id,
      kind: "browser",
      folderId: null,
      lifetime: "global",
      title: options.title?.trim() || titleFromUrl(url),
      description: url,
      url,
      path: null,
      readonly: true,
      loading: false,
      saveState: "idle",
      saveError: null,
    })
  }
  if (options.background) return id
  fileStore.setActiveFileTabId(id)
  useWorkspaceLayoutStore.getState().selectWorkspaceTab({
    kind: "file",
    id,
    type: "browser",
  })
  return id
}

/** 将后端推送的 `browser://download` 事件归并到当前 Tab 的最近下载记录。 */
export function reduceBrowserDownloadEvent(
  current: BrowserDownloadEvent | null,
  event: BrowserDownloadEvent,
  tabId: string
): BrowserDownloadEvent | null {
  if (event.tabId !== tabId) return current
  const fileName =
    event.fileName?.trim() ||
    (current && current.id === event.id ? current.fileName : "") ||
    "download"
  const path =
    event.path ?? (current && current.id === event.id ? current.path : null)
  return {
    tabId: event.tabId,
    id: event.id,
    fileName,
    path,
    state: event.state,
  }
}

/** 根据原生 WebView 导航/标题事件更新对应 Browser Tab 的元数据。 */
export function updateBrowserTabMeta(
  tabId: string,
  patch: { url?: string; title?: string }
): void {
  useWorkspaceFileStore.setState((state) => ({
    fileTabs: state.fileTabs.map((tab) => {
      if (tab.id !== tabId || tab.kind !== "browser") return tab
      const nextUrl = patch.url ?? tab.url
      const nextTitle =
        patch.title && patch.title.trim() ? patch.title.trim() : tab.title
      return {
        ...tab,
        url: nextUrl,
        title: nextTitle,
        description: nextUrl,
      }
    }),
  }))
}

function browserTabIds(): Set<string> {
  return new Set(
    useWorkspaceFileStore
      .getState()
      .fileTabs.filter((tab) => tab.kind === "browser")
      .map((tab) => tab.id)
  )
}

let browserEventsInstalled = false

/**
 * 桌面端常驻：同步网页的导航/标题、`target=_blank` 与 Agent 打开的新 Tab；
 * Tab 从工作区移除时才销毁网页（视图卸载只隐藏）。在文件 Tab 恢复之后调用一次：
 * 先关掉没有对应 Tab 的网页（前端整页刷新后的残留）。
 */
export function installBrowserEvents(host: {
  /** Agent 经控制面关掉 Tab 后，走正常的关闭流程移除界面上的 Tab。 */
  closeTab: (tabId: string) => void
}): void {
  if (browserEventsInstalled) return
  browserEventsInstalled = true

  // 关掉 Tab 就关掉对应网页；远程端的网页开在宿主那台电脑上，同样要关
  let known = browserTabIds()
  const closeRemovedPages = () =>
    useWorkspaceFileStore.subscribe(() => {
      const next = browserTabIds()
      for (const id of known) {
        if (!next.has(id)) {
          void browserAction({ action: "close", tabId: id }).catch(
            () => undefined
          )
        }
      }
      known = next
    })
  if (isRemoteBrowser()) {
    closeRemovedPages()
    return
  }

  const start = () => {
    void subscribe<{ tabId: string; url: string }>(
      "browser://navigated",
      ({ tabId, url }) => updateBrowserTabMeta(tabId, { url })
    ).catch(() => undefined)
    void subscribe<{ tabId: string; title: string }>(
      "browser://title-changed",
      ({ tabId, title }) => updateBrowserTabMeta(tabId, { title })
    ).catch(() => undefined)
    void subscribe<{ url: string; tabId?: string; background?: boolean }>(
      "browser://open-tab",
      ({ url, tabId, background }) => {
        if (url) openBrowserTab(url, { id: tabId, background })
      }
    ).catch(() => undefined)
    void subscribe<{ tabId: string }>("browser://closed", ({ tabId }) => {
      if (browserTabIds().has(tabId)) host.closeTab(tabId)
    }).catch(() => undefined)

    known = browserTabIds()
    closeRemovedPages()

    void browserAction<{ tabs: { tabId: string }[] }>({ action: "list" })
      .then(({ tabs }) => {
        const open = browserTabIds()
        for (const { tabId } of tabs) {
          if (!open.has(tabId)) {
            void browserAction({ action: "close", tabId }).catch(
              () => undefined
            )
          }
        }
      })
      .catch(() => undefined)
  }

  if (isLocalDesktop()) {
    void isBuiltinBrowserAvailable().then((available) => {
      if (available) start()
    })
    return
  }
  start()
}
