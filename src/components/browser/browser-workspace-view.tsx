"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  RefreshCw,
  Send,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { openUrl } from "@/lib/platform"
import { isRemoteBrowser } from "@/lib/transport/detect"
import { subscribeNativeOcclusion } from "@/lib/native-occlusion"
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
  updateBrowserTabMeta,
  type BrowserConsoleEntry,
  type BrowserScreenshotResult,
  type BrowserSnapshot,
} from "./browser-actions"
import { RemoteBrowserCanvas } from "./remote-browser-canvas"

/**
 * 通用浏览器 Tab 内容区：
 * - 桌面端（Tauri 3 CEF）：挂载原生 Chromium 子 WebView，共享全局登录态，弹窗/拖动/切 Tab 时自动隐藏避免遮挡（何时让位见 `native-occlusion`），让位期间用截图垫住网页区。
 * - 手机/远程端：通过宿主 CEF CDP 画面流展示真实页面并转发点击、滚动与输入，另可在系统浏览器打开。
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
  const remote = isRemoteBrowser()
  const { isActive: settingsActive } = useSettingsWorkspace()
  const { send: sendToAgent } = useSendToAgent()

  const [address, setAddress] = useState(tab.url)
  const [remoteRefresh, setRemoteRefresh] = useState(0)
  const [sendingToAgent, setSendingToAgent] = useState(false)
  const [occluded, setOccluded] = useState(false)
  // 让位期间垫在网页区的最后一帧（原生 WebView 隐藏后这里否则是空白）
  const [frozenFrame, setFrozenFrame] = useState<string | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const mountedNativeRef = useRef(false)
  const initialUrlRef = useRef(tab.url)
  const boundsRafRef = useRef<number | null>(null)
  const lastBoundsKeyRef = useRef<string | null>(null)

  // 地址栏与原生导航保持同步（编辑中不强覆盖）
  const editingRef = useRef(false)
  useEffect(() => {
    if (!editingRef.current) {
      setAddress(tab.url)
    }
  }, [tab.url])

  const nativeEligible = !remote && visible && active && !settingsActive
  const nativeEligibleRef = useRef(nativeEligible)
  useEffect(() => {
    nativeEligibleRef.current = nativeEligible
  }, [nativeEligible])

  // 主界面有浮层或正在拖动时让位：先截一帧垫底再隐藏原生 WebView
  useEffect(() => {
    if (remote) return
    let seq = 0
    const unsubscribe = subscribeNativeOcclusion((next) => {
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
    })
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
    lastBoundsKeyRef.current = null
    void browserAction({
      action: "open",
      tabId: tab.id,
      url: initialUrlRef.current,
      x: rect?.left ?? 0,
      y: rect?.top ?? 0,
      width: rect?.width ?? 800,
      height: rect?.height ?? 600,
      visible: Boolean(rect && rect.width >= 4 && rect.height >= 4),
      seq: nextPlacementSeq(),
    }).catch((error) => {
      toast.error(String((error as Error)?.message ?? error))
    })

    return () => {
      mountedNativeRef.current = false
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

  // 视口尺寸、Tab 切换、浮层状态变化时同步原生 WebView bounds / 显隐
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
  }, [remote, scheduleSyncBounds, syncBoundsNow])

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

  const handleReload = () => {
    void browserAction({ action: "reload", tabId: tab.id })
      .then(() => {
        if (remote) setRemoteRefresh((n) => n + 1)
      })
      .catch(() => {
        if (remote) setRemoteRefresh((n) => n + 1)
      })
  }

  const handleOpenExternal = () => {
    if (remote) {
      window.open(tab.url, "_blank", "noopener,noreferrer")
    } else {
      void openUrl(tab.url, { external: true })
    }
  }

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

  const btnClass = cn(
    FILE_TOOLBAR_BUTTON,
    "text-muted-foreground hover:text-foreground"
  )

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-background">
      {active && (
        <>
          <FileViewerToolbar>
            <div className="flex h-full min-w-0 items-center gap-1 px-2">
              <button
                type="button"
                className={btnClass}
                title={t("back")}
                aria-label={t("back")}
                onClick={handleBack}
              >
                <ArrowLeft className="size-3.5" />
              </button>
              <button
                type="button"
                className={btnClass}
                title={t("forward")}
                aria-label={t("forward")}
                onClick={handleForward}
              >
                <ArrowRight className="size-3.5" />
              </button>
              <button
                type="button"
                className={btnClass}
                title={t("reload")}
                aria-label={t("reload")}
                onClick={handleReload}
              >
                <RefreshCw className="size-3.5" />
              </button>
              <form
                className="min-w-0 flex-1"
                onSubmit={(event) => {
                  event.preventDefault()
                  editingRef.current = false
                  navigateTo(address)
                }}
              >
                <input
                  type="text"
                  value={address}
                  onFocus={(event) => {
                    editingRef.current = true
                    event.currentTarget.select()
                  }}
                  onBlur={() => {
                    editingRef.current = false
                  }}
                  onChange={(event) => setAddress(event.target.value)}
                  placeholder={t("addressPlaceholder")}
                  aria-label={t("addressPlaceholder")}
                  className="h-7 w-full rounded-md border border-border bg-muted/40 px-2.5 text-xs text-foreground outline-none focus:border-primary/60 focus:bg-background"
                />
              </form>
            </div>
          </FileViewerToolbar>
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
      <div ref={viewportRef} className="relative min-h-0 flex-1 bg-background">
        {remote ? (
          <RemoteBrowserCanvas
            tabId={tab.id}
            url={tab.url}
            active={visible && active && !settingsActive}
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
    </div>
  )
}
