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
  Ellipsis,
  ExternalLink,
  Globe,
  Loader2,
  Search,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { openUrl, revealItemInDir, subscribe } from "@/lib/platform"
import { isRemoteBrowser } from "@/lib/transport/detect"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import type { BrowserWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  FILE_TOOLBAR_BUTTON,
  FileViewerToolbar,
} from "@/components/files/file-viewer-runtime"
import {
  browserAction,
  browserAddressParts,
  nextPlacementSeq,
  normalizeBrowserUrl,
  reduceBrowserDownloadEvent,
  updateBrowserTabMeta,
  type BrowserDownloadEvent,
  type BrowserNavState,
  type BrowserNavStateEvent,
} from "./browser-actions"
import {
  recordBrowserHistory,
  searchBrowserHistory,
  type BrowserHistoryEntry,
} from "./browser-history"
import {
  browserGuestAnchorName,
  setBrowserGuestShown,
} from "./browser-guest-layer"
import { BrowserLoadFailure } from "./browser-load-failure"
import { BrowserPagePrompt } from "./browser-page-prompt"
import { installBrowserPageEvents, useBrowserPages } from "./browser-page-store"
import { BrowserPasswordFillDropdown } from "./browser-password-fill-dropdown"
import { installBrowserPasswordEvents } from "./browser-password-page-store"
import { BrowserPasswordSaveButton } from "./browser-password-save-button"
import { BrowserSaveSourceDialog } from "./browser-save-source-dialog"
import { RemoteBrowserCanvas } from "./remote-browser-canvas"

/** 网页打不开已经盖在网页上说明了，不再重复提示。 */
function reportLoadFailure(tabId: string, error: unknown): void {
  if (useBrowserPages.getState().loadErrors[tabId]) return
  toast.error(String((error as Error)?.message ?? error))
}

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
 * - 桌面端：这里只留出位置（CSS 锚点），网页在固定层里贴过来（见 `browser-guest-layer.tsx`），共享全局登录态。
 * - 手机/远程端：通过宿主内置浏览器的 CDP 画面流展示真实页面并转发点击、滚动与输入，另可在系统浏览器打开。
 * 视图卸载只隐藏网页；Tab 关闭时由 `installBrowserEvents` 销毁。
 */
/** 与 electron/native-capabilities.cjs 的 `BROWSER_SHORTCUTS` 一致；刷新借用菜单的 Reload。 */
type BrowserShortcut =
  | "devtools"
  | "find"
  | "address"
  | "reload"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"

const MOD_SHORTCUTS: Record<string, BrowserShortcut> = {
  f: "find",
  l: "address",
  r: "reload",
  "=": "zoomIn",
  "+": "zoomIn",
  "-": "zoomOut",
  "0": "zoomReset",
}

function shortcutOf(event: KeyboardEvent): BrowserShortcut | undefined {
  if (event.key === "F12") return "devtools"
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return undefined
  return MOD_SHORTCUTS[event.key.toLowerCase()]
}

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
  const remote = isRemoteBrowser()
  const { isActive: settingsActive } = useSettingsWorkspace()

  const [address, setAddress] = useState(tab.url)
  const [addressFocused, setAddressFocused] = useState(false)
  const [historyMatches, setHistoryMatches] = useState<BrowserHistoryEntry[]>(
    []
  )
  const [activeHistoryIndex, setActiveHistoryIndex] = useState(-1)
  const [remoteRefresh, setRemoteRefresh] = useState(0)
  const [navState, setNavState] = useState<BrowserNavState>({
    canGoBack: false,
    canGoForward: false,
    isLoading: false,
  })
  const [zoomPercent, setZoomPercent] = useState(100)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState("")
  const [saveSourceOpen, setSaveSourceOpen] = useState(false)
  const [latestDownload, setLatestDownload] =
    useState<BrowserDownloadEvent | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const addressInputRef = useRef<HTMLInputElement | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const mountedNativeRef = useRef(false)
  const initialUrlRef = useRef(tab.url)

  // 地址栏与原生导航保持同步（编辑中不强覆盖），同时写入本地访问历史
  const editingRef = useRef(false)
  useEffect(() => {
    if (!editingRef.current) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 网页自己跳转后同步，正在输入时不覆盖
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

  useEffect(() => {
    if (remote) return
    installBrowserPasswordEvents()
    installBrowserPageEvents()
  }, [remote])

  // 桌面端打开网页（已存在则复用，地址不变不重新导航）
  useEffect(() => {
    if (remote) return
    const el = viewportRef.current
    const rect = el?.getBoundingClientRect()
    mountedNativeRef.current = true
    void browserAction({
      action: "open",
      tabId: tab.id,
      url: initialUrlRef.current,
      width: rect?.width ?? 800,
      height: rect?.height ?? 600,
      visible: Boolean(
        nativeEligibleRef.current && rect && rect.width >= 4 && rect.height >= 4
      ),
      seq: nextPlacementSeq(),
    })
      .then(() => {
        // 加载途中已切走或关掉：标签可能已不存在，不再查它的状态
        if (!mountedNativeRef.current) return
        return Promise.all([
          browserAction<BrowserNavState>({
            action: "nav_state",
            tabId: tab.id,
          }).then((state) => {
            if (!mountedNativeRef.current) return
            setNavState({
              canGoBack: Boolean(state.canGoBack),
              canGoForward: Boolean(state.canGoForward),
              isLoading: Boolean(state.isLoading),
            })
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
      })
      .catch((error) => {
        reportLoadFailure(tab.id, error)
      })

    return () => {
      mountedNativeRef.current = false
      void browserAction({
        action: "bounds",
        tabId: tab.id,
        visible: false,
        seq: nextPlacementSeq(),
      }).catch(() => undefined)
    }
  }, [remote, tab.id])

  // 显隐：位置由 CSS 锚点跟随，这里只告诉固定层与主进程看不看得见；
  // 尺寸供隐藏后截图沿用
  useEffect(() => {
    if (remote) return
    setBrowserGuestShown(tab.id, nativeEligible)
    const rect = viewportRef.current?.getBoundingClientRect()
    void browserAction({
      action: "bounds",
      tabId: tab.id,
      visible: nativeEligible,
      ...(rect && rect.width >= 4 && rect.height >= 4
        ? { width: rect.width, height: rect.height }
        : {}),
      seq: nextPlacementSeq(),
    }).catch((error) => {
      console.warn("[BrowserView] placement failed", tab.id, error)
    })
    return () => setBrowserGuestShown(tab.id, false)
  }, [nativeEligible, remote, tab.id])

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
          reportLoadFailure(tab.id, error)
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
    void browserAction({
      action: "devtools",
      tabId: tab.id,
      mode: "toggle",
    }).catch((error) => {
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

  const runShortcut = useCallback(
    (shortcut: BrowserShortcut) => {
      if (shortcut === "devtools") handleToggleDevtools()
      else if (shortcut === "find") openFindBar()
      else if (shortcut === "reload") handleReload()
      else if (shortcut === "zoomIn") handleZoom("in")
      else if (shortcut === "zoomOut") handleZoom("out")
      else if (shortcut === "zoomReset") handleZoom("reset")
      else {
        addressInputRef.current?.focus()
        addressInputRef.current?.select()
      }
    },
    [handleReload, handleToggleDevtools, handleZoom, openFindBar]
  )

  // 桌面端快捷键：焦点在主界面时从这里收
  useEffect(() => {
    if (remote || !visible || !active || settingsActive) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && findOpen) {
        event.preventDefault()
        closeFindBar()
        return
      }
      const shortcut = shortcutOf(event)
      if (!shortcut) return
      event.preventDefault()
      runShortcut(shortcut)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [
    active,
    closeFindBar,
    findOpen,
    remote,
    runShortcut,
    settingsActive,
    visible,
  ])

  // 焦点在网页里时主界面收不到按键，由主进程的应用菜单转来
  useEffect(() => {
    if (!nativeEligible) return
    let disposed = false
    let unlisten: (() => void) | null = null
    void subscribe<{ tabId: string; shortcut: BrowserShortcut }>(
      "browser://shortcut",
      (payload) => {
        if (!disposed && payload.tabId === tab.id) runShortcut(payload.shortcut)
      }
    )
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [nativeEligible, runShortcut, tab.id])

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

  const canSaveSource = !remote && isExtractableBrowserUrl(tab.url)
  const btnClass = cn(
    FILE_TOOLBAR_BUTTON,
    "text-muted-foreground hover:text-foreground"
  )
  const addressParts = addressFocused ? null : browserAddressParts(address)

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
                <span className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center">
                  {addressParts?.insecure ? (
                    <TriangleAlert
                      role="img"
                      aria-label={t("notSecure")}
                      className="size-3.5 text-destructive"
                    />
                  ) : (
                    <Globe
                      aria-hidden="true"
                      className="size-3.5 text-muted-foreground"
                    />
                  )}
                </span>
                {addressParts && (
                  <span
                    aria-hidden="true"
                    data-browser-address=""
                    className="pointer-events-none absolute inset-y-0 right-9 left-8 truncate text-xs leading-7 text-muted-foreground"
                  >
                    <span className="text-foreground">{addressParts.host}</span>
                    {addressParts.rest}
                  </span>
                )}
                <input
                  ref={addressInputRef}
                  type="text"
                  value={address}
                  onFocus={(event) => {
                    // 切到别的窗口又回来：接着输入
                    if (editingRef.current) return
                    editingRef.current = true
                    setAddressFocused(true)
                    setHistoryMatches(searchBrowserHistory("", 8))
                    setActiveHistoryIndex(-1)
                    event.currentTarget.select()
                  }}
                  onBlur={(event) => {
                    // 切到别的窗口也会失焦，但输入框仍是当前元素：输了一半的留着
                    if (document.activeElement === event.currentTarget) return
                    // 没提交的输入不留着：不在编辑时，这里显示的必须是网页真正的地址
                    if (editingRef.current) setAddress(tab.url)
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
                  className={cn(
                    "h-7 w-full rounded-full bg-muted/70 pr-9 pl-8 text-xs text-foreground transition-colors outline-none hover:bg-muted focus:bg-background focus:ring-1 focus:ring-primary/50",
                    addressParts && "text-transparent"
                  )}
                />
                {!remote && (
                  <button
                    type="button"
                    className={cn(
                      btnClass,
                      "absolute top-0.5 right-1 h-6 w-6 rounded-full"
                    )}
                    disabled={!canSaveSource}
                    title={t("saveToSource")}
                    aria-label={t("saveToSource")}
                    onClick={() => setSaveSourceOpen(true)}
                  >
                    <BookmarkPlus className="size-3.5" />
                  </button>
                )}
                {addressFocused && historyMatches.length > 0 && (
                  <div
                    role="listbox"
                    className="absolute inset-x-0 top-full z-50 mt-1 max-h-64 overflow-y-auto rounded-xl border border-border bg-popover py-1 text-popover-foreground shadow-md"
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
              {!remote && <BrowserPasswordSaveButton tabId={tab.id} />}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className={btnClass}
                    title={t("more")}
                    aria-label={t("more")}
                  >
                    <Ellipsis className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-56"
                  onCloseAutoFocus={(event) => {
                    // 刚选了页内查找：焦点给查找框，不还给菜单按钮
                    if (!findInputRef.current) return
                    event.preventDefault()
                    findInputRef.current.focus()
                  }}
                >
                  {!remote && (
                    <>
                      <DropdownMenuItem onSelect={openFindBar}>
                        <Search />
                        {t("find")}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      {/* 缩放常要连点几次：选了不关菜单 */}
                      <DropdownMenuItem
                        onSelect={(event) => {
                          event.preventDefault()
                          handleZoom("in")
                        }}
                      >
                        <ZoomIn />
                        {t("zoomIn")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={(event) => {
                          event.preventDefault()
                          handleZoom("out")
                        }}
                      >
                        <ZoomOut />
                        {t("zoomOut")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={zoomPercent === 100}
                        onSelect={(event) => {
                          event.preventDefault()
                          handleZoom("reset")
                        }}
                      >
                        <RotateCcw />
                        {t("zoomReset")}
                        <DropdownMenuShortcut className="tracking-normal tabular-nums">
                          {zoomPercent}%
                        </DropdownMenuShortcut>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onSelect={handleToggleDevtools}>
                        <Code2 />
                        {t("devtools")}
                        <DropdownMenuShortcut>F12</DropdownMenuShortcut>
                      </DropdownMenuItem>
                    </>
                  )}
                  <DropdownMenuItem onSelect={handleOpenExternal}>
                    <ExternalLink />
                    {t("openExternal")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              {!remote && navState.isLoading && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-primary/15"
                >
                  <div className="berth-loading-slide h-full w-1/3 bg-primary" />
                </div>
              )}
            </div>
          </FileViewerToolbar>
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
        style={
          remote ? undefined : { anchorName: browserGuestAnchorName(tab.id) }
        }
      >
        {remote && (
          <RemoteBrowserCanvas
            tabId={tab.id}
            url={tab.url}
            active={visible && !settingsActive}
            refreshSignal={remoteRefresh}
          />
        )}
        {!remote && (
          <>
            <BrowserLoadFailure tabId={tab.id} onRetry={handleReload} />
            <BrowserPasswordFillDropdown
              tabId={tab.id}
              visible={nativeEligible}
            />
          </>
        )}
        {!remote && visible && findOpen && (
          <div className="absolute top-2 right-3 z-30 flex h-9 items-center gap-0.5 rounded-xl border border-border bg-popover pr-1.5 pl-3 shadow-md">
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
              className="h-6 w-40 bg-transparent text-xs text-foreground outline-none"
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
        {nativeEligible && <BrowserPagePrompt tabId={tab.id} />}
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
