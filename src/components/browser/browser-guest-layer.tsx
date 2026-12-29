"use client"

/**
 * 内置浏览器网页的固定层（仅桌面端）。
 *
 * `<webview>` 在 DOM 里一移动就会重建、丢掉页面状态，所以全部挂在这一层里不动，
 * 用 CSS 锚点贴到 `BrowserWorkspaceView` 留出的位置；切 Tab、分屏、调宽只改样式。
 * 它们是普通 DOM，浮层、菜单、拖动影子照常盖在上面。做法取自 Orca（stablyai/orca，MIT）
 * 的 BrowserPaneOverlayLayer / webview-registry / webview-drag-passthrough。
 *
 * 要不要某个网页由主进程决定（`electron/browser-manager.cjs` 发 `browser://guest`），
 * 看不看得见由 `BrowserWorkspaceView` 决定。
 */

import { useEffect, useRef } from "react"
import { useLocale } from "next-intl"
import { isLocalDesktop, subscribe } from "@/lib/platform"
import { localizedTitle, usePluginViewsStore } from "@/lib/plugins/plugin-views"
import { useOptionalPointer } from "@/pointer"
import type { BrowserSelectionActionEvent } from "../../../electron/contracts"
import { browserAction } from "./browser-actions"
import { BrowserPagePrompt } from "./browser-page-prompt"

/** 与 `electron/browser-manager.cjs` 的 DEFAULT_PARTITION 一致；不一致会被拒绝挂载。 */
const PARTITION = "persist:berth-browser"

interface BrowserGuestState {
  tabId: string
  mounted: boolean
  /** 没显示时也要出画面（截图、推流、Agent 操作）。 */
  paint?: boolean
  width?: number
  height?: number
}

type WebviewElement = HTMLElement & { getWebContentsId(): number }

const webviews = new Map<string, WebviewElement>()
const states = new Map<string, BrowserGuestState>()
const shown = new Set<string>()
let layer: HTMLElement | null = null
let dragging = false
/** 从网页右键菜单打开的划词面板；网页藏起来或换了地址时关掉。 */
let selectionPanel: { tabId: string; url: string; close(): void } | null = null

function closeSelectionPanel(tabId: string): void {
  if (selectionPanel?.tabId !== tabId) return
  selectionPanel.close()
  selectionPanel = null
}

export function browserGuestAnchorName(tabId: string): string {
  return `--berth-browser-${tabId.replace(/[^\w-]/g, "_")}`
}

function applyStyle(tabId: string): void {
  const webview = webviews.get(tabId)
  const state = states.get(tabId)
  if (!webview || !state) return
  const visible = shown.has(tabId)
  const { style } = webview
  // 隐藏前把焦点还给主界面，否则键盘输入会落进看不见的网页
  if (!visible && document.activeElement === webview) webview.blur()
  webview.inert = !visible
  style.display = visible || state.paint ? "flex" : "none"
  style.opacity = visible ? "" : "0"
  style.pointerEvents = visible && !dragging ? "auto" : "none"
  style.left = visible ? "anchor(left)" : "0"
  style.top = visible ? "anchor(top)" : "0"
  style.width = visible ? "anchor-size(width)" : `${state.width}px`
  style.height = visible ? "anchor-size(height)" : `${state.height}px`
}

function mount(tabId: string): void {
  const webview = document.createElement("webview") as WebviewElement
  webview.setAttribute("partition", PARTITION)
  webview.setAttribute("src", "about:blank")
  // 不加这个属性 window.open 会被静默丢弃；开新 Tab 还是小窗口由主进程决定
  webview.setAttribute("allowpopups", "")
  webview.style.position = "fixed"
  webview.style.zIndex = "0"
  webview.style.setProperty("position-anchor", browserGuestAnchorName(tabId))
  const attach = () => {
    if (webviews.get(tabId) !== webview) return
    let webContentsId: number
    try {
      webContentsId = webview.getWebContentsId()
    } catch {
      // did-attach 可能比编号先到
      setTimeout(attach, 10)
      return
    }
    void browserAction({ action: "attach_guest", tabId, webContentsId }).catch(
      (error) => {
        console.warn("[BrowserGuest] attach failed", tabId, error)
      }
    )
  }
  // 主进程不加载空白页（加载过就不能恢复浏览记录），所以没有 dom-ready 可等
  webview.addEventListener("did-attach", attach, { once: true })
  webviews.set(tabId, webview)
  applyStyle(tabId)
  layer?.appendChild(webview)
}

function applyState(state: BrowserGuestState): void {
  const { tabId } = state
  if (!state.mounted) {
    states.delete(tabId)
    const webview = webviews.get(tabId)
    webviews.delete(tabId)
    if (document.activeElement === webview) webview?.blur()
    webview?.remove()
    return
  }
  states.set(tabId, state)
  if (webviews.has(tabId)) applyStyle(tabId)
  else mount(tabId)
}

/** 面板里的浏览器 Tab 是否正显示在界面上。 */
export function setBrowserGuestShown(tabId: string, visible: boolean): void {
  if (visible) shown.add(tabId)
  else {
    shown.delete(tabId)
    closeSelectionPanel(tabId)
  }
  applyStyle(tabId)
}

/** 把键盘焦点交还给网页。 */
export function focusBrowserGuest(tabId: string): void {
  if (shown.has(tabId)) webviews.get(tabId)?.focus()
}

/**
 * 主界面里按下鼠标（拖分隔条、拖 Tab、划选）到松开期间，网页不接收指针，
 * 否则光标一进网页主界面就收不到后续事件。
 */
function installDragPassthrough(): () => void {
  const set = (next: boolean) => {
    if (dragging === next) return
    dragging = next
    for (const tabId of webviews.keys()) applyStyle(tabId)
  }
  const start = () => set(true)
  const end = () => set(false)
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  window.addEventListener("pointerdown", start, options)
  window.addEventListener("pointerup", end, options)
  window.addEventListener("blur", end, options)
  // HTML5 拖动开始时指针事件会被取消，之后任何指针事件都说明拖动已结束
  window.addEventListener("dragstart", start, options)
  window.addEventListener("dragend", end, options)
  window.addEventListener("drop", end, options)
  window.addEventListener(
    "pointermove",
    (event) => {
      if (event.buttons === 0) end()
    },
    options
  )
  return () => controller.abort()
}

/** 订阅好之后再要一次全量，补上之前错过的。返回清理函数。 */
function installBrowserGuestLayer(element: HTMLElement): () => void {
  layer = element
  let disposed = false
  let unlisten: (() => void) | null = null
  const receive = (state: BrowserGuestState) => {
    if (!disposed) applyState(state)
  }
  const removePassthrough = installDragPassthrough()
  void subscribe<BrowserGuestState>("browser://guest", receive)
    .then((fn) => {
      if (disposed) return fn()
      unlisten = fn
      return browserAction<{ guests: BrowserGuestState[] }>({
        action: "list_guests",
      }).then(({ guests }) => guests.forEach(receive))
    })
    .catch((error) => console.warn("[BrowserGuest] install failed", error))
  return () => {
    disposed = true
    unlisten?.()
    removePassthrough()
    for (const tabId of [...webviews.keys()])
      applyState({ tabId, mounted: false })
    layer = null
  }
}

/** 网页右键菜单里的划词动作：把启用的插件动作交给主进程，点了之后在网页上打开划词面板。 */
function useBrowserSelectionActions(): void {
  const locale = useLocale()
  const actions = usePluginViewsStore((state) => state.selectionActions)
  const showMenu = useOptionalPointer()?.showMenu

  useEffect(() => {
    if (!isLocalDesktop()) return
    void browserAction({
      action: "selection_actions",
      actions: actions.map((action) => ({
        key: `${action.plugin}/${action.id}`,
        title: localizedTitle(action.title, locale),
      })),
    }).catch((error) =>
      console.warn("[BrowserGuest] selection actions failed", error)
    )
  }, [actions, locale])

  useEffect(() => {
    if (!isLocalDesktop() || !showMenu) return
    let disposed = false
    const unlisten: (() => void)[] = []
    const listen = <T,>(event: string, handler: (payload: T) => void) =>
      void subscribe<T>(event, (payload) => {
        if (!disposed) handler(payload)
      })
        .then((fn) => (disposed ? fn() : unlisten.push(fn)))
        .catch((error) =>
          console.warn("[BrowserGuest] subscribe failed", event, error)
        )
    listen<BrowserSelectionActionEvent>(
      "browser://selection-action",
      ({ tabId, key, text, x, y, url, title }) => {
        const action = usePluginViewsStore
          .getState()
          .selectionActions.find((item) => `${item.plugin}/${item.id}` === key)
        if (!action || !shown.has(tabId)) return
        const close = showMenu(
          {
            excerpt: text,
            editable: false,
            source: { identity: { type: "url", url, title }, excerpt: text },
          },
          { x, y },
          action
        )
        selectionPanel = { tabId, url, close }
      }
    )
    listen<{ tabId: string; url: string }>(
      "browser://navigated",
      ({ tabId, url }) => {
        // 只换锚点还是同一页（滚动时自己改锚点的网页很多）
        const page = (value?: string) => value?.split("#")[0]
        if (page(url) !== page(selectionPanel?.url)) closeSelectionPanel(tabId)
      }
    )
    return () => {
      disposed = true
      unlisten.forEach((fn) => fn())
    }
  }, [showMenu])
}

/**
 * 放在工作区外壳里、随它常驻：和面板同一个层叠上下文，面板里的下拉与落点提示
 * （z-50）才能盖在网页上。
 */
export function BrowserGuestLayer() {
  const ref = useRef<HTMLDivElement | null>(null)
  useBrowserSelectionActions()
  useEffect(() => {
    if (!ref.current || !isLocalDesktop()) return
    return installBrowserGuestLayer(ref.current)
  }, [])
  return (
    <>
      <div ref={ref} data-browser-guest-layer="" />
      <BrowserPagePrompt tabId={null} />
    </>
  )
}
