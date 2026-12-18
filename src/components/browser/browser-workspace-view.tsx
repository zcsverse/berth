"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  Code2,
  Download,
  ExternalLink,
  Link2,
  Loader2,
  RefreshCw,
  Send,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { openUrl, revealItemInDir, subscribe } from "@/lib/platform"
import { isRemoteBrowser } from "@/lib/transport/detect"
import {
  NATIVE_OCCLUDER_ATTR,
  subscribeNativeOcclusion,
} from "@/lib/native-occlusion"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import type { BrowserWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { workspaceTabContextDocumentId } from "@/lib/files/workspace-context-registry"
import { useDocumentContext } from "@/contexts/document-context"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import {
  FILE_TOOLBAR_BUTTON,
  FileTabButton,
  FileViewerToolbar,
} from "@/components/files/file-viewer-runtime"
import {
  copyPlainToClipboard,
  useOptionalPointer,
  type PointerMenuExtraAction,
  type PointerSelection,
} from "@/pointer"
import {
  browserAction,
  nextPlacementSeq,
  normalizeBrowserUrl,
  openBrowserTab,
  reduceBrowserDownloadEvent,
  updateBrowserTabMeta,
  type BrowserConsoleEntry,
  type BrowserContextMenuEvent,
  type BrowserDownloadEvent,
  type BrowserExtractedArticle,
  type BrowserNavState,
  type BrowserNavStateEvent,
  type BrowserScreenshotResult,
  type BrowserSelectionEvent,
  type BrowserSnapshot,
} from "./browser-actions"
import {
  recordBrowserHistory,
  searchBrowserHistory,
  type BrowserHistoryEntry,
} from "./browser-history"
import { BrowserSaveSourceDialog } from "./browser-save-source-dialog"
import { RemoteBrowserCanvas } from "./remote-browser-canvas"

function isHttpUrl(raw?: string | null): raw is string {
  return Boolean(raw && /^https?:\/\//i.test(raw.trim()))
}

const ARTICLE_EXTRACT_DEBOUNCE_MS = 300

/** 判断当前浏览器地址是否可提取正文（排除空地址与 `about:blank`）。 */
function isExtractableBrowserUrl(raw?: string | null): boolean {
  const trimmed = (raw ?? "").trim()
  return Boolean(trimmed) && trimmed.toLowerCase() !== "about:blank"
}

/** 读取 Berth 当前主题的 `--selection` 颜色并转为标准 rgb/rgba，避免部分网页不识别 oklch。 */
function resolveThemeSelectionColor(): string {
  if (typeof window === "undefined") return ""
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue("--selection")
    .trim()
  if (!raw) return ""
  try {
    const canvas = document.createElement("canvas")
    const ctx = canvas.getContext("2d", { willReadFrequently: true })
    if (!ctx) return raw
    ctx.fillStyle = "rgb(1, 2, 3)"
    const sentinel = ctx.fillStyle
    ctx.fillStyle = raw
    if (ctx.fillStyle === sentinel) return raw
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    if (a === 0) return raw
    return a === 255
      ? `rgb(${r}, ${g}, ${b})`
      : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`
  } catch {
    return raw
  }
}

/**
 * 通用浏览器 Tab 内容区：
 * - 桌面端（Electron WebContentsView，见 `electron/browser-manager.cjs`）：挂载原生 Chromium 子视图，共享全局登录态，弹窗/拖动/切 Tab 时自动隐藏避免遮挡（何时让位见 `native-occlusion`），让位期间用截图垫住网页区。
 * - 手机/远程端：通过宿主内置浏览器的 CDP 画面流展示真实页面并转发点击、滚动与输入，另可在系统浏览器打开。
 * 视图卸载只隐藏原生 WebView；Tab 关闭时由 `installBrowserEvents` 销毁。
 */
export function BrowserWorkspaceView({
  tab,
  visible,
  active,
}: {
  tab: BrowserWorkspaceTab
  visible: boolean
  active: boolean
}) {
  const t = useTranslations("Browser")
  const tPointer = useTranslations("Pointer")
  const remote = isRemoteBrowser()
  const { isActive: settingsActive } = useSettingsWorkspace()
  const { registerDocument } = useDocumentContext()
  const { send: sendToAgent } = useSendToAgent()
  const pointer = useOptionalPointer()
  const pointerRef = useRef(pointer)
  const sendToAgentRef = useRef(sendToAgent)
  const browserMenuOwnedRef = useRef(false)
  const browserSelectionOwnedRef = useRef(false)
  const activeRef = useRef(active)
  const extractSeqRef = useRef(0)
  useEffect(() => {
    activeRef.current = active
  }, [active])
  useEffect(() => {
    pointerRef.current = pointer
    if (!pointer?.isMenuOpen) {
      browserMenuOwnedRef.current = false
    }
  }, [pointer])
  useEffect(() => {
    sendToAgentRef.current = sendToAgent
  }, [sendToAgent])

  const [address, setAddress] = useState(tab.url)
  const [addressFocused, setAddressFocused] = useState(false)
  const [historyMatches, setHistoryMatches] = useState<BrowserHistoryEntry[]>(
    []
  )
  const [activeHistoryIndex, setActiveHistoryIndex] = useState(-1)
  const [remoteRefresh, setRemoteRefresh] = useState(0)
  const [sendingToAgent, setSendingToAgent] = useState(false)
  const [occluded, setOccluded] = useState(false)
  const [navState, setNavState] = useState<BrowserNavState>({
    canGoBack: false,
    canGoForward: false,
    isLoading: false,
  })
  const [nativeReady, setNativeReady] = useState(false)
  const [devtoolsOpen, setDevtoolsOpen] = useState(false)
  const [zoomPercent, setZoomPercent] = useState(100)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState("")
  const [saveSourceOpen, setSaveSourceOpen] = useState(false)
  const [latestDownload, setLatestDownload] =
    useState<BrowserDownloadEvent | null>(null)
  // 让位期间垫在网页区的最后一帧（原生 WebView 隐藏后这里否则是空白）
  const [frozenFrame, setFrozenFrame] = useState<string | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const addressInputRef = useRef<HTMLInputElement | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const mountedNativeRef = useRef(false)
  const initialUrlRef = useRef(tab.url)
  const boundsRafRef = useRef<number | null>(null)
  const lastBoundsKeyRef = useRef<string | null>(null)

  // 地址栏与原生导航保持同步（编辑中不强覆盖），同时写入本地访问历史
  const editingRef = useRef(false)
  useEffect(() => {
    if (!editingRef.current) {
      setAddress(tab.url)
    }
    recordBrowserHistory(tab.url, tab.title)
  }, [tab.url, tab.title])

  // 可见即显示；active 只管快捷键、文档上下文和选区（分屏/切项目时可见但不 active）
  const nativeEligible = !remote && visible && !settingsActive
  const nativeEligibleRef = useRef(nativeEligible)
  useEffect(() => {
    nativeEligibleRef.current = nativeEligible
  }, [nativeEligible])

  const navStateRef = useRef(navState)
  useEffect(() => {
    navStateRef.current = navState
  }, [navState])
  const tabMetaRef = useRef({ url: tab.url, title: tab.title })
  useEffect(() => {
    tabMetaRef.current = { url: tab.url, title: tab.title }
  }, [tab.url, tab.title])

  // 订阅当前 Tab 的原生导航栈与加载态
  useEffect(() => {
    if (remote) return
    let disposed = false
    let unlisten: (() => void) | null = null
    void subscribe<BrowserNavStateEvent>("browser://nav-state", (payload) => {
      if (disposed || payload.tabId !== tab.id) return
      setNavState({
        canGoBack: Boolean(payload.canGoBack),
        canGoForward: Boolean(payload.canGoForward),
        isLoading: Boolean(payload.isLoading),
      })
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [remote, tab.id])

  // 订阅当前 Tab 的原生下载状态事件
  useEffect(() => {
    if (remote) return
    let disposed = false
    let unlisten: (() => void) | null = null
    void subscribe<BrowserDownloadEvent>("browser://download", (payload) => {
      if (disposed) return
      setLatestDownload((current) =>
        reduceBrowserDownloadEvent(current, payload, tab.id)
      )
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [remote, tab.id])

  // 主界面有浮层覆盖视口或正在拖动时让位：先截一帧垫底再隐藏原生 WebView
  useEffect(() => {
    if (remote) return
    let seq = 0
    const unsubscribe = subscribeNativeOcclusion(
      (next) => {
        const mySeq = ++seq
        if (!next) {
          setOccluded(false)
          return
        }
        // 只截正在显示的 WebView（隐藏的去截会被后端当远程端挪到屏幕外）
        const frame = nativeEligibleRef.current
          ? browserAction<BrowserScreenshotResult>({
              action: "screenshot",
              tabId: tab.id,
              quality: 85,
              timeoutMs: 500,
            }).then(
              (shot) => shot.dataUrl,
              () => null
            )
          : Promise.resolve(null)
        void frame.then((dataUrl) => {
          if (mySeq !== seq) return
          setFrozenFrame(dataUrl)
          setOccluded(true)
        })
      },
      {
        getTargetRect: () =>
          viewportRef.current?.getBoundingClientRect() ?? null,
      }
    )
    return () => {
      seq += 1
      unsubscribe()
    }
  }, [remote, tab.id])

  const shouldShowNative = nativeEligible && !occluded

  const syncBoundsNow = useCallback(() => {
    if (remote || !mountedNativeRef.current) return
    const el = viewportRef.current
    const rect = el && shouldShowNative ? el.getBoundingClientRect() : null
    const x = Math.round(rect?.left ?? 0)
    const y = Math.round(rect?.top ?? 0)
    const width = Math.round(rect?.width ?? 0)
    const height = Math.round(rect?.height ?? 0)
    const nextVisible = width >= 4 && height >= 4
    const key = nextVisible ? `${x},${y},${width},${height}` : "hidden"
    if (lastBoundsKeyRef.current === key) return
    lastBoundsKeyRef.current = key
    // 每次发完整的期望摆放；没送到就清掉去重记录，下次同步重发
    void browserAction({
      action: "bounds",
      tabId: tab.id,
      x,
      y,
      width,
      height,
      visible: nextVisible,
      seq: nextPlacementSeq(),
    }).catch((error) => {
      console.warn("[BrowserView] bounds failed", tab.id, error)
      if (lastBoundsKeyRef.current === key) lastBoundsKeyRef.current = null
    })
  }, [remote, shouldShowNative, tab.id])

  const scheduleSyncBounds = useCallback(() => {
    if (boundsRafRef.current !== null) return
    boundsRafRef.current = window.requestAnimationFrame(() => {
      boundsRafRef.current = null
      syncBoundsNow()
    })
  }, [syncBoundsNow])

  // 桌面端挂载原生 CEF Child WebView（已存在则复用，地址不变不重新导航）
  useEffect(() => {
    if (remote) return
    const el = viewportRef.current
    const rect = el?.getBoundingClientRect()
    mountedNativeRef.current = true
    setNativeReady(false)
    lastBoundsKeyRef.current = null
    void browserAction({
      action: "open",
      tabId: tab.id,
      url: initialUrlRef.current,
      x: rect?.left ?? 0,
      y: rect?.top ?? 0,
      width: rect?.width ?? 800,
      height: rect?.height ?? 600,
      visible: Boolean(
        nativeEligibleRef.current && rect && rect.width >= 4 && rect.height >= 4
      ),
      seq: nextPlacementSeq(),
    })
      .then(() =>
        Promise.all([
          browserAction<BrowserNavState>({
            action: "nav_state",
            tabId: tab.id,
          })
            .then((state) => {
              if (!mountedNativeRef.current) return
              setNavState({
                canGoBack: Boolean(state.canGoBack),
                canGoForward: Boolean(state.canGoForward),
                isLoading: Boolean(state.isLoading),
              })
            })
            .finally(() => {
              if (mountedNativeRef.current) setNativeReady(true)
            }),
          browserAction<{ percent: number }>({
            action: "zoom",
            tabId: tab.id,
            mode: "get",
          })
            .then((res) => {
              if (!mountedNativeRef.current) return
              if (typeof res?.percent === "number") {
                setZoomPercent(res.percent)
              }
            })
            .catch(() => undefined),
          browserAction({
            action: "theme_selection",
            tabId: tab.id,
            color: resolveThemeSelectionColor(),
          }).catch(() => undefined),
        ])
      )
      .catch((error) => {
        toast.error(String((error as Error)?.message ?? error))
      })

    return () => {
      mountedNativeRef.current = false
      setNativeReady(false)
      lastBoundsKeyRef.current = null
      if (boundsRafRef.current !== null) {
        window.cancelAnimationFrame(boundsRafRef.current)
        boundsRafRef.current = null
      }
      void browserAction({
        action: "bounds",
        tabId: tab.id,
        visible: false,
        seq: nextPlacementSeq(),
      }).catch(() => undefined)
    }
  }, [remote, tab.id])

  // 桌面端主题切换时同步 `--selection` 颜色到子 WebView 默认 `::selection`
  useEffect(() => {
    if (remote || typeof document === "undefined") return
    let lastColor = ""
    const syncColor = () => {
      if (!mountedNativeRef.current) return
      const next = resolveThemeSelectionColor()
      if (!next || next === lastColor) return
      lastColor = next
      void browserAction({
        action: "theme_selection",
        tabId: tab.id,
        color: next,
      }).catch(() => undefined)
    }
    const observer = new MutationObserver(syncColor)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    })
    return () => observer.disconnect()
  }, [remote, tab.id])

  // 订阅 CEF 子 WebView 的非编辑区划词事件与右键上下文事件，统一桥接至 PointerProvider
  useEffect(() => {
    if (remote) return
    let disposed = false
    let unlistenSelection: (() => void) | null = null
    let unlistenContextMenu: (() => void) | null = null

    void subscribe<BrowserSelectionEvent>("browser://selection", (payload) => {
      if (disposed || payload.tabId !== tab.id) return
      const activePointer = pointerRef.current
      if (!activePointer) return
      const text = (payload.text ?? "").trim()
      if (!text) {
        if (browserSelectionOwnedRef.current) {
          browserSelectionOwnedRef.current = false
          activePointer.reportSelection(null)
        }
        if (browserMenuOwnedRef.current) {
          browserMenuOwnedRef.current = false
          activePointer.closeMenu()
        }
        return
      }
      if (!nativeEligibleRef.current) return
      const vpRect = viewportRef.current?.getBoundingClientRect()
      if (!vpRect || vpRect.width <= 0 || vpRect.height <= 0) return

      const anchorX = Math.max(
        vpRect.left + 12,
        Math.min(
          vpRect.right - 12,
          vpRect.left + (payload.rect.left + payload.rect.right) / 2
        )
      )
      const anchorY = Math.max(
        vpRect.top + 8,
        Math.min(vpRect.bottom - 8, vpRect.top + payload.rect.top)
      )
      const pageUrl = payload.url || tabMetaRef.current.url
      const pageTitle = payload.title || tabMetaRef.current.title
      const selection: PointerSelection = {
        excerpt: text,
        editable: false,
        source: {
          identity: {
            type: "url",
            url: pageUrl,
            ...(pageTitle ? { title: pageTitle } : {}),
          },
          excerpt: text,
        },
      }
      browserSelectionOwnedRef.current = true
      activePointer.reportSelection(selection)
      browserMenuOwnedRef.current = true
      activePointer.showMenu(
        selection,
        { x: anchorX, y: anchorY },
        { mode: "browser", minTop: vpRect.top + 8 }
      )
    })
      .then((fn) => {
        if (disposed) fn()
        else unlistenSelection = fn
      })
      .catch(() => undefined)

    void subscribe<BrowserContextMenuEvent>(
      "browser://contextmenu",
      (payload) => {
        if (disposed || payload.tabId !== tab.id) return
        if (!nativeEligibleRef.current) return
        const activePointer = pointerRef.current
        const vpRect = viewportRef.current?.getBoundingClientRect()
        if (
          !activePointer ||
          !vpRect ||
          vpRect.width <= 0 ||
          vpRect.height <= 0
        ) {
          return
        }

        const selectionText = (payload.selectionText ?? "").trim()
        const linkUrl = isHttpUrl(payload.linkUrl)
          ? payload.linkUrl.trim()
          : null
        const pageUrl = payload.url || tabMetaRef.current.url
        const pageTitle = payload.title || tabMetaRef.current.title
        const selection: PointerSelection = selectionText
          ? {
              excerpt: selectionText,
              editable: Boolean(payload.isEditable),
              source: {
                identity: {
                  type: "url",
                  url: pageUrl,
                  ...(pageTitle ? { title: pageTitle } : {}),
                },
                excerpt: selectionText,
              },
            }
          : {
              excerpt: "",
              editable: Boolean(payload.isEditable),
              source: null,
            }

        const extraActions: PointerMenuExtraAction[] = []
        if (linkUrl) {
          extraActions.push(
            {
              id: "browser-open-in-new-tab",
              label: t("openInNewTab"),
              icon: (
                <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              ),
              onSelect: () => {
                openBrowserTab(linkUrl)
              },
            },
            {
              id: "browser-copy-link",
              label: t("copyLink"),
              icon: (
                <Link2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              ),
              onSelect: () => {
                void copyPlainToClipboard(linkUrl).then((ok) => {
                  if (!ok) toast.error(tPointer("copyFailed"))
                })
              },
            }
          )
        }
        if (selectionText) {
          extraActions.push({
            id: "browser-send-selection-to-agent",
            label: t("sendSelectionToAgent"),
            icon: (
              <Send className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ),
            onSelect: () => {
              const header = t("agentPage", {
                title: pageTitle || pageUrl,
                url: pageUrl,
              })
              void sendToAgentRef
                .current(`${header}\n\n${selectionText}`)
                .catch((error) => {
                  toast.error(String((error as Error)?.message ?? error))
                })
            },
          })
        }
        if (!linkUrl && !selectionText) {
          const currentNav = navStateRef.current
          extraActions.push(
            {
              id: "browser-back",
              label: t("back"),
              icon: (
                <ArrowLeft className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              ),
              disabled: !currentNav.canGoBack,
              onSelect: () => {
                void browserAction({ action: "back", tabId: tab.id }).catch(
                  () => undefined
                )
              },
            },
            {
              id: "browser-forward",
              label: t("forward"),
              icon: (
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              ),
              disabled: !currentNav.canGoForward,
              onSelect: () => {
                void browserAction({ action: "forward", tabId: tab.id }).catch(
                  () => undefined
                )
              },
            },
            {
              id: "browser-reload",
              label: t("reload"),
              icon: (
                <RefreshCw className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              ),
              onSelect: () => {
                void browserAction({ action: "reload", tabId: tab.id }).catch(
                  () => undefined
                )
              },
            }
          )
        }
        extraActions.push({
          id: "browser-inspect",
          label: t("inspectElement"),
          icon: (
            <Code2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ),
          onSelect: () => {
            void browserAction<{ open: boolean }>({
              action: "devtools",
              tabId: tab.id,
              mode: "open",
            })
              .then((res) => {
                setDevtoolsOpen(Boolean(res?.open ?? true))
              })
              .catch((error) => {
                toast.error(String((error as Error)?.message ?? error))
              })
          },
        })

        const anchorX = Math.max(
          vpRect.left + 8,
          Math.min(vpRect.right - 8, vpRect.left + payload.x)
        )
        const anchorY = Math.max(
          vpRect.top + 8,
          Math.min(vpRect.bottom - 8, vpRect.top + payload.y)
        )
        browserMenuOwnedRef.current = true
        activePointer.showMenu(
          selection,
          { x: anchorX, y: anchorY },
          {
            mode: "browser",
            minTop: vpRect.top + 8,
            extraActions,
          }
        )
      }
    )
      .then((fn) => {
        if (disposed) fn()
        else unlistenContextMenu = fn
      })
      .catch(() => undefined)

    return () => {
      disposed = true
      unlistenSelection?.()
      unlistenContextMenu?.()
    }
  }, [remote, t, tPointer, tab.id])

  // 切离浏览器 Tab 时立即清理本视图持有的网页选区，避免切换页面后残留旧选区
  useEffect(() => {
    if (!active && browserSelectionOwnedRef.current) {
      browserSelectionOwnedRef.current = false
      pointerRef.current?.reportSelection(null)
    }
  }, [active])

  // 前台激活且页面加载完成后，防抖提取正文并登记到统一阅读区上下文
  const contextDocumentId = workspaceTabContextDocumentId(tab)
  useEffect(() => {
    if (
      remote ||
      !nativeReady ||
      !active ||
      navState.isLoading ||
      !isExtractableBrowserUrl(tab.url)
    ) {
      extractSeqRef.current += 1
      return
    }
    const requestSeq = ++extractSeqRef.current
    const timer = window.setTimeout(() => {
      void browserAction<BrowserExtractedArticle>({
        action: "extract_article",
        tabId: tab.id,
        includeCleanHtml: false,
      })
        .then((article) => {
          // 切页、失活或已有更新请求时丢弃过期响应，避免覆盖新页面上下文
          if (requestSeq !== extractSeqRef.current || !activeRef.current) return
          if (!article || typeof article !== "object") return
          const resolvedUrl = (
            article.url ||
            tabMetaRef.current.url ||
            ""
          ).trim()
          if (!isExtractableBrowserUrl(resolvedUrl)) return
          const resolvedTitle =
            (article.title || tabMetaRef.current.title || "").trim() ||
            resolvedUrl
          const markdown =
            typeof article.markdown === "string" ? article.markdown : ""
          const revision =
            typeof article.navigationRevision === "number"
              ? String(article.navigationRevision)
              : null

          registerDocument({
            id: contextDocumentId,
            kind: "browser",
            title: resolvedTitle,
            path: null,
            url: resolvedUrl,
            mime: "text/markdown",
            content: markdown,
            revision,
          })

          const selectionText =
            typeof article.selection === "string"
              ? article.selection.trim()
              : ""
          if (selectionText) {
            browserSelectionOwnedRef.current = true
            pointerRef.current?.reportSelection({
              excerpt: selectionText,
              editable: false,
              source: {
                identity: {
                  type: "url",
                  url: resolvedUrl,
                  ...(resolvedTitle ? { title: resolvedTitle } : {}),
                },
                excerpt: selectionText,
              },
            })
          } else if (browserSelectionOwnedRef.current) {
            browserSelectionOwnedRef.current = false
            pointerRef.current?.reportSelection(null)
          }
        })
        .catch(() => {
          // 远程无头模式或 extract_article 不可用时静默降级，保留宿主登记的基础 title + url
        })
    }, ARTICLE_EXTRACT_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(timer)
      extractSeqRef.current += 1
    }
  }, [
    active,
    contextDocumentId,
    nativeReady,
    navState.isLoading,
    registerDocument,
    remote,
    tab.id,
    tab.title,
    tab.url,
  ])

  // 视口尺寸、Tab 切换、浮层状态变化时同步原生 WebView bounds / 显隐
  const hasDownloadBar = !remote && visible && latestDownload !== null
  useEffect(() => {
    if (remote) return
    syncBoundsNow()
    const el = viewportRef.current
    if (!el) return
    const ro = new ResizeObserver(() => scheduleSyncBounds())
    ro.observe(el)
    // 兜底核对：窗口重新获得焦点 / 页面重新可见时不信去重记录，整份重发（后端相同就不动原生视图）
    const resync = () => {
      lastBoundsKeyRef.current = null
      scheduleSyncBounds()
    }
    window.addEventListener("resize", scheduleSyncBounds)
    window.addEventListener("focus", resync)
    document.addEventListener("visibilitychange", resync)
    return () => {
      ro.disconnect()
      window.removeEventListener("resize", scheduleSyncBounds)
      window.removeEventListener("focus", resync)
      document.removeEventListener("visibilitychange", resync)
      if (boundsRafRef.current !== null) {
        window.cancelAnimationFrame(boundsRafRef.current)
        boundsRafRef.current = null
      }
    }
  }, [hasDownloadBar, remote, scheduleSyncBounds, syncBoundsNow])

  const navigateTo = useCallback(
    (raw: string) => {
      const nextUrl = normalizeBrowserUrl(raw)
      setAddress(nextUrl)
      updateBrowserTabMeta(tab.id, { url: nextUrl })
      void browserAction({
        action: "navigate",
        tabId: tab.id,
        url: nextUrl,
      })
        .then(() => {
          if (remote) setRemoteRefresh((n) => n + 1)
        })
        .catch((error) => {
          if (remote) {
            // 宿主尚未挂载该 Tab 时，交由 screenshot 自动隐藏创建并导航
            setRemoteRefresh((n) => n + 1)
            return
          }
          toast.error(String((error as Error)?.message ?? error))
        })
    },
    [remote, tab.id]
  )

  const handleBack = () => {
    void browserAction({ action: "back", tabId: tab.id })
      .then(() => {
        if (remote) setRemoteRefresh((n) => n + 1)
      })
      .catch(() => undefined)
  }

  const handleForward = () => {
    void browserAction({ action: "forward", tabId: tab.id })
      .then(() => {
        if (remote) setRemoteRefresh((n) => n + 1)
      })
      .catch(() => undefined)
  }

  const handleReload = useCallback(() => {
    void browserAction({ action: "reload", tabId: tab.id })
      .then(() => {
        if (remote) setRemoteRefresh((n) => n + 1)
      })
      .catch(() => {
        if (remote) setRemoteRefresh((n) => n + 1)
      })
  }, [remote, tab.id])

  const handleStop = useCallback(() => {
    void browserAction({ action: "stop", tabId: tab.id }).catch(() => undefined)
  }, [tab.id])

  const handleToggleDevtools = useCallback(() => {
    void browserAction<{ open: boolean }>({
      action: "devtools",
      tabId: tab.id,
      mode: "toggle",
    })
      .then((res) => {
        setDevtoolsOpen(Boolean(res?.open))
      })
      .catch((error) => {
        toast.error(String((error as Error)?.message ?? error))
      })
  }, [tab.id])

  const handleZoom = useCallback(
    (mode: "in" | "out" | "reset") => {
      if (remote) return
      void browserAction<{ percent: number }>({
        action: "zoom",
        tabId: tab.id,
        mode,
      })
        .then((res) => {
          if (typeof res?.percent === "number") {
            setZoomPercent(res.percent)
          }
        })
        .catch(() => undefined)
    },
    [remote, tab.id]
  )

  const runFind = useCallback(
    (
      query: string,
      options: { forward?: boolean; findNext?: boolean } = {}
    ) => {
      if (remote) return
      if (!query) {
        void browserAction({ action: "stop_find", tabId: tab.id }).catch(
          () => undefined
        )
        return
      }
      void browserAction({
        action: "find",
        tabId: tab.id,
        query,
        forward: options.forward ?? true,
        matchCase: false,
        findNext: options.findNext ?? false,
      }).catch(() => undefined)
    },
    [remote, tab.id]
  )

  const openFindBar = useCallback(() => {
    if (remote) return
    setFindOpen(true)
    window.requestAnimationFrame(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    })
  }, [remote])

  const closeFindBar = useCallback(() => {
    setFindOpen(false)
    if (!remote) {
      void browserAction({ action: "stop_find", tabId: tab.id }).catch(
        () => undefined
      )
    }
  }, [remote, tab.id])

  // 桌面端快捷键：查找、聚焦地址栏、刷新、缩放、DevTools
  useEffect(() => {
    if (remote || !visible || !active || settingsActive) return
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey
      if (event.key === "F12") {
        event.preventDefault()
        handleToggleDevtools()
        return
      }
      if (event.key === "Escape" && findOpen) {
        event.preventDefault()
        closeFindBar()
        return
      }
      if (!mod || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === "f") {
        event.preventDefault()
        openFindBar()
      } else if (key === "l") {
        event.preventDefault()
        addressInputRef.current?.focus()
        addressInputRef.current?.select()
      } else if (key === "r") {
        event.preventDefault()
        handleReload()
      } else if (event.key === "=" || event.key === "+") {
        event.preventDefault()
        handleZoom("in")
      } else if (event.key === "-") {
        event.preventDefault()
        handleZoom("out")
      } else if (event.key === "0") {
        event.preventDefault()
        handleZoom("reset")
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [
    active,
    closeFindBar,
    findOpen,
    handleReload,
    handleToggleDevtools,
    handleZoom,
    openFindBar,
    remote,
    settingsActive,
    visible,
  ])

  const handleOpenExternal = () => {
    if (remote) {
      window.open(tab.url, "_blank", "noopener,noreferrer")
    } else {
      void openUrl(tab.url, { external: true })
    }
  }

  const handleRevealDownload = useCallback(() => {
    const path = latestDownload?.path
    if (!path || latestDownload?.state !== "completed") return
    void revealItemInDir(path).catch((error) => {
      toast.error(String((error as Error)?.message ?? error))
    })
  }, [latestDownload])

  const handleSendToAgent = async () => {
    if (sendingToAgent) return
    setSendingToAgent(true)
    try {
      const [snapshot, logs] = await Promise.all([
        browserAction<BrowserSnapshot>({
          action: "snapshot",
          tabId: tab.id,
        }).catch(() => null),
        browserAction<BrowserConsoleEntry[]>({
          action: "console",
          tabId: tab.id,
        }).catch(() => []),
      ])
      const parts: string[] = [
        t("agentPage", {
          title: snapshot?.title || tab.title,
          url: snapshot?.url || tab.url,
        }),
      ]
      if (Array.isArray(logs) && logs.length > 0) {
        const recent = logs
          .slice(-10)
          .map((item) => `[${item.level}] ${item.text}`)
          .join("\n")
        parts.push(`${t("agentConsole")}\n\`\`\`\n${recent}\n\`\`\``)
      }
      if (snapshot?.text) {
        parts.push(`${t("agentExcerpt")}\n${snapshot.text.slice(0, 6000)}`)
      }
      await sendToAgent(parts.join("\n\n"))
    } catch (error) {
      toast.error(String((error as Error)?.message ?? error))
    } finally {
      setSendingToAgent(false)
    }
  }

  const canSaveSource = !remote && isExtractableBrowserUrl(tab.url)
  const btnClass = cn(
    FILE_TOOLBAR_BUTTON,
    "text-muted-foreground hover:text-foreground"
  )

  return (
    <div
      data-pointer-mode="browser"
      className="flex h-full min-h-0 w-full flex-col bg-background"
    >
      {visible && (
        <>
          <FileViewerToolbar>
            <div className="relative flex h-full min-w-0 items-center gap-1 px-2">
              <button
                type="button"
                className={btnClass}
                disabled={!remote && !navState.canGoBack}
                title={t("back")}
                aria-label={t("back")}
                onClick={handleBack}
              >
                <ArrowLeft className="size-3.5" />
              </button>
              <button
                type="button"
                className={btnClass}
                disabled={!remote && !navState.canGoForward}
                title={t("forward")}
                aria-label={t("forward")}
                onClick={handleForward}
              >
                <ArrowRight className="size-3.5" />
              </button>
              {!remote && navState.isLoading ? (
                <button
                  type="button"
                  className={btnClass}
                  title={t("stop")}
                  aria-label={t("stop")}
                  onClick={handleStop}
                >
                  <X className="size-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  className={btnClass}
                  title={t("reload")}
                  aria-label={t("reload")}
                  onClick={handleReload}
                >
                  <RefreshCw className="size-3.5" />
                </button>
              )}
              <form
                className="relative min-w-0 flex-1"
                onSubmit={(event) => {
                  event.preventDefault()
                  const picked =
                    activeHistoryIndex >= 0
                      ? historyMatches[activeHistoryIndex]
                      : null
                  editingRef.current = false
                  setAddressFocused(false)
                  setActiveHistoryIndex(-1)
                  addressInputRef.current?.blur()
                  navigateTo(picked ? picked.url : address)
                }}
              >
                <input
                  ref={addressInputRef}
                  type="text"
                  value={address}
                  onFocus={(event) => {
                    editingRef.current = true
                    setAddressFocused(true)
                    setHistoryMatches(searchBrowserHistory("", 8))
                    setActiveHistoryIndex(-1)
                    event.currentTarget.select()
                  }}
                  onBlur={() => {
                    editingRef.current = false
                    setAddressFocused(false)
                    setActiveHistoryIndex(-1)
                  }}
                  onChange={(event) => {
                    const nextVal = event.target.value
                    setAddress(nextVal)
                    setHistoryMatches(searchBrowserHistory(nextVal, 8))
                    setActiveHistoryIndex(-1)
                  }}
                  onKeyDown={(event) => {
                    if (!addressFocused || historyMatches.length === 0) return
                    if (event.key === "ArrowDown") {
                      event.preventDefault()
                      setActiveHistoryIndex((idx) =>
                        idx + 1 >= historyMatches.length ? 0 : idx + 1
                      )
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault()
                      setActiveHistoryIndex((idx) =>
                        idx <= 0 ? historyMatches.length - 1 : idx - 1
                      )
                    } else if (event.key === "Escape") {
                      event.preventDefault()
                      setAddressFocused(false)
                      setActiveHistoryIndex(-1)
                      editingRef.current = false
                      setAddress(tab.url)
                      addressInputRef.current?.blur()
                    }
                  }}
                  placeholder={t("addressPlaceholder")}
                  aria-label={t("addressPlaceholder")}
                  className="h-7 w-full rounded-md border border-border bg-muted/40 px-2.5 text-xs text-foreground outline-none focus:border-primary/60 focus:bg-background"
                />
                {addressFocused && historyMatches.length > 0 && (
                  <div
                    role="listbox"
                    {...{ [NATIVE_OCCLUDER_ATTR]: "" }}
                    className="absolute inset-x-0 top-full z-50 mt-1 max-h-64 overflow-y-auto rounded-md border border-border bg-popover py-1 text-popover-foreground shadow-md"
                  >
                    {historyMatches.map((entry, idx) => (
                      <button
                        key={entry.url}
                        type="button"
                        role="option"
                        aria-selected={idx === activeHistoryIndex}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          editingRef.current = false
                          setAddressFocused(false)
                          setActiveHistoryIndex(-1)
                          addressInputRef.current?.blur()
                          navigateTo(entry.url)
                        }}
                        className={cn(
                          "flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors",
                          idx === activeHistoryIndex
                            ? "bg-accent text-accent-foreground"
                            : "hover:bg-accent/60"
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate font-medium">
                          {entry.title}
                        </span>
                        <span className="max-w-[50%] shrink-0 truncate text-[11px] text-muted-foreground">
                          {entry.url}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </form>
              {!remote && (
                <button
                  type="button"
                  className={btnClass}
                  disabled={!canSaveSource}
                  title={t("saveToSource")}
                  aria-label={t("saveToSource")}
                  onClick={() => setSaveSourceOpen(true)}
                >
                  <BookmarkPlus className="size-3.5" />
                </button>
              )}
              {!remote && zoomPercent !== 100 && (
                <button
                  type="button"
                  onClick={() => handleZoom("reset")}
                  title={t("zoomReset")}
                  aria-label={t("zoomReset")}
                  className="h-7 shrink-0 rounded px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-primary/8 hover:text-foreground"
                >
                  {zoomPercent}%
                </button>
              )}
              {!remote && findOpen && (
                <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-background pl-2 pr-0.5">
                  <input
                    ref={findInputRef}
                    type="text"
                    value={findQuery}
                    onChange={(event) => {
                      const nextVal = event.target.value
                      setFindQuery(nextVal)
                      runFind(nextVal, { forward: true, findNext: false })
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault()
                        runFind(findQuery, {
                          forward: !event.shiftKey,
                          findNext: true,
                        })
                      } else if (event.key === "Escape") {
                        event.preventDefault()
                        closeFindBar()
                      }
                    }}
                    placeholder={t("findPlaceholder")}
                    aria-label={t("findPlaceholder")}
                    className="h-6 w-36 bg-transparent text-xs text-foreground outline-none"
                  />
                  <button
                    type="button"
                    className={cn(btnClass, "h-6 w-6")}
                    disabled={!findQuery}
                    title={t("findPrev")}
                    aria-label={t("findPrev")}
                    onClick={() =>
                      runFind(findQuery, { forward: false, findNext: true })
                    }
                  >
                    <ChevronUp className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    className={cn(btnClass, "h-6 w-6")}
                    disabled={!findQuery}
                    title={t("findNext")}
                    aria-label={t("findNext")}
                    onClick={() =>
                      runFind(findQuery, { forward: true, findNext: true })
                    }
                  >
                    <ChevronDown className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    className={cn(btnClass, "h-6 w-6")}
                    title={t("findClose")}
                    aria-label={t("findClose")}
                    onClick={closeFindBar}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              )}
              {!remote && navState.isLoading && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-primary/15"
                >
                  <div className="h-full w-1/3 animate-pulse bg-primary" />
                </div>
              )}
            </div>
          </FileViewerToolbar>
          {!remote && (
            <FileTabButton
              icon={Code2}
              label={t("devtools")}
              pressed={devtoolsOpen}
              onClick={handleToggleDevtools}
            />
          )}
          <FileTabButton
            icon={Send}
            label={t("sendToAgent")}
            onClick={() => void handleSendToAgent()}
          />
          <FileTabButton
            icon={ExternalLink}
            label={t("openExternal")}
            onClick={handleOpenExternal}
          />
        </>
      )}
      {!remote && visible && latestDownload && (
        <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/30 px-2.5 text-xs">
          {latestDownload.state === "completed" && latestDownload.path ? (
            <button
              type="button"
              title={t("revealDownload")}
              aria-label={t("revealDownload")}
              onClick={handleRevealDownload}
              className="flex min-w-0 items-center gap-1.5 text-left text-foreground transition-colors hover:underline"
            >
              <Download className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{latestDownload.fileName}</span>
            </button>
          ) : (
            <div
              className={cn(
                "flex min-w-0 items-center gap-1.5",
                latestDownload.state === "failed"
                  ? "text-destructive"
                  : "text-muted-foreground"
              )}
            >
              {latestDownload.state === "started" ? (
                <Loader2 className="size-3.5 shrink-0 animate-spin" />
              ) : latestDownload.state === "failed" ? (
                <AlertCircle className="size-3.5 shrink-0" />
              ) : (
                <Download className="size-3.5 shrink-0" />
              )}
              <span className="truncate">{latestDownload.fileName}</span>
              {latestDownload.state === "failed" && (
                <span className="shrink-0 font-medium">
                  {t("downloadFailed")}
                </span>
              )}
            </div>
          )}
          <button
            type="button"
            className={cn(btnClass, "h-5 w-5 shrink-0")}
            title={t("dismissDownload")}
            aria-label={t("dismissDownload")}
            onClick={() => setLatestDownload(null)}
          >
            <X className="size-3" />
          </button>
        </div>
      )}
      <div
        ref={viewportRef}
        data-pointer-mode="browser"
        className="relative min-h-0 flex-1 bg-background"
      >
        {remote ? (
          <RemoteBrowserCanvas
            tabId={tab.id}
            url={tab.url}
            active={visible && !settingsActive}
            refreshSignal={remoteRefresh}
          />
        ) : occluded && frozenFrame ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={frozenFrame}
            alt=""
            draggable={false}
            className="pointer-events-none absolute inset-0 size-full select-none"
          />
        ) : null}
      </div>
      {!remote && (
        <BrowserSaveSourceDialog
          open={saveSourceOpen}
          onOpenChange={setSaveSourceOpen}
          tabId={tab.id}
          pageTitle={tab.title}
          pageUrl={tab.url}
          getCurrentUrl={() => tabMetaRef.current.url}
        />
      )}
    </div>
  )
}
