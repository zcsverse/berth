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
  Loader2,
  RefreshCw,
  Send,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { openUrl, revealItemInDir, subscribe } from "@/lib/platform"
import { isRemoteBrowser } from "@/lib/transport/detect"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import type { BrowserWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import {
  FILE_TOOLBAR_BUTTON,
  FileTabButton,
  FileViewerToolbar,
} from "@/components/files/file-viewer-runtime"
import {
  browserAction,
  nextPlacementSeq,
  normalizeBrowserUrl,
  reduceBrowserDownloadEvent,
  updateBrowserTabMeta,
  type BrowserConsoleEntry,
  type BrowserDownloadEvent,
  type BrowserNavState,
  type BrowserNavStateEvent,
  type BrowserSnapshot,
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
  const { send: sendToAgent } = useSendToAgent()

  const [address, setAddress] = useState(tab.url)
  const [addressFocused, setAddressFocused] = useState(false)
  const [historyMatches, setHistoryMatches] = useState<BrowserHistoryEntry[]>(
    []
  )
  const [activeHistoryIndex, setActiveHistoryIndex] = useState(-1)
  const [remoteRefresh, setRemoteRefresh] = useState(0)
  const [sendingToAgent, setSendingToAgent] = useState(false)
  const [navState, setNavState] = useState<BrowserNavState>({
    canGoBack: false,
    canGoForward: false,
    isLoading: false,
  })
  const [devtoolsOpen, setDevtoolsOpen] = useState(false)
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
              {!remote && <BrowserPasswordSaveButton tabId={tab.id} />}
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
