"use client"

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
  type WheelEvent,
} from "react"
import { CornerDownLeft, Delete } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  browserAction,
  updateBrowserTabMeta,
  type BrowserScreenshotResult,
} from "./browser-actions"

/** 静止时的低频刷新间隔（弱网省流）。 */
const IDLE_POLL_MS = 1800
/** 发生点击/滚动/导航后的快速补帧延迟。 */
const ACTION_REFRESH_MS = 320
/** 判定为轻触点击而非拖动滚动的最大位移（像素）。 */
const TAP_SLOP_PX = 8

/**
 * 将 `object-contain` 图像内的屏幕指针坐标映射到宿主 CEF 逻辑视口坐标。
 * 当容器与截图宽高比不一致时，先扣除上下或左右留白区域，再按实际绘制矩形换算。
 */
export function mapContainPoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  frameWidth: number,
  frameHeight: number
): { x: number; y: number } | null {
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    frameWidth <= 0 ||
    frameHeight <= 0
  ) {
    return null
  }
  const boxRatio = rect.width / rect.height
  const imgRatio = frameWidth / frameHeight
  let renderWidth = rect.width
  let renderHeight = rect.height
  let offsetX = 0
  let offsetY = 0
  if (boxRatio > imgRatio) {
    renderWidth = rect.height * imgRatio
    offsetX = (rect.width - renderWidth) / 2
  } else if (boxRatio < imgRatio) {
    renderHeight = rect.width / imgRatio
    offsetY = (rect.height - renderHeight) / 2
  }
  const rx = (clientX - rect.left - offsetX) / renderWidth
  const ry = (clientY - rect.top - offsetY) / renderHeight
  if (rx < 0 || rx > 1 || ry < 0 || ry > 1) return null
  return {
    x: Math.round(rx * frameWidth),
    y: Math.round(ry * frameHeight),
  }
}

interface RemoteBrowserCanvasProps {
  tabId: string
  url: string
  active: boolean
  /** 外部导航/刷新递增该序号以立即补抓新帧。 */
  refreshSignal: number
}

/**
 * 远程浏览器画面视图：
 * - 拉取宿主 CEF 渲染的真实画面（不受 X-Frame-Options 限制，复用宿主网络与登录态）；
 * - 支持触摸/点击精确坐标映射、单指拖动/滚轮滚动、底部文本与回车输入。
 */
export function RemoteBrowserCanvas({
  tabId,
  url,
  active,
  refreshSignal,
}: RemoteBrowserCanvasProps) {
  const t = useTranslations("Browser")
  const [frame, setFrame] = useState<BrowserScreenshotResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [inputText, setInputText] = useState("")

  const imgRef = useRef<HTMLImageElement | null>(null)
  const inFlightRef = useRef(false)
  const timerRef = useRef<number | null>(null)
  const disposedRef = useRef(false)
  const urlRef = useRef(url)
  urlRef.current = url

  // 触摸/指针手势状态：区分轻触点击与拖动滚动
  const pointerRef = useRef<{
    id: number
    startX: number
    startY: number
    lastY: number
    moved: boolean
  } | null>(null)
  const wheelPendingRef = useRef<{
    x: number
    y: number
    dx: number
    dy: number
  } | null>(null)
  const wheelTimerRef = useRef<number | null>(null)

  const clearScheduled = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const captureFrame = useCallback(async () => {
    if (
      disposedRef.current ||
      !active ||
      document.hidden ||
      inFlightRef.current
    ) {
      return
    }
    inFlightRef.current = true
    try {
      const res = await browserAction<BrowserScreenshotResult>({
        action: "screenshot",
        tabId,
        url: urlRef.current,
        width: 960,
        height: 680,
        quality: 70,
      })
      if (disposedRef.current) return
      setFrame(res)
      setError(null)
      if (res.url || res.title) {
        updateBrowserTabMeta(tabId, {
          url: res.url || undefined,
          title: res.title || undefined,
        })
      }
    } catch (err) {
      if (!disposedRef.current) {
        setError(String((err as Error)?.message ?? err))
      }
    } finally {
      inFlightRef.current = false
      if (!disposedRef.current && active && !document.hidden) {
        clearScheduled()
        timerRef.current = window.setTimeout(() => {
          void captureFrame()
        }, IDLE_POLL_MS)
      }
    }
  }, [active, clearScheduled, tabId])

  const scheduleQuickRefresh = useCallback(
    (delay = ACTION_REFRESH_MS) => {
      if (!active || document.hidden) return
      clearScheduled()
      timerRef.current = window.setTimeout(() => {
        void captureFrame()
      }, delay)
    },
    [active, captureFrame, clearScheduled]
  )

  useEffect(() => {
    disposedRef.current = false
    if (active) {
      void captureFrame()
    } else {
      clearScheduled()
    }
    const onVisibility = () => {
      if (document.hidden) {
        clearScheduled()
      } else if (active) {
        void captureFrame()
      }
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      disposedRef.current = true
      clearScheduled()
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [active, captureFrame, clearScheduled])

  useEffect(() => {
    if (refreshSignal > 0 && active) {
      scheduleQuickRefresh(250)
    }
  }, [refreshSignal, active, scheduleQuickRefresh])

  useEffect(() => {
    return () => {
      if (wheelTimerRef.current !== null) {
        window.clearTimeout(wheelTimerRef.current)
      }
    }
  }, [])

  /** 将屏幕指针坐标映射为宿主 CEF 视口逻辑坐标（扣除 object-contain 留白）。 */
  const mapPoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const img = imgRef.current
      if (!img || !frame) return null
      return mapContainPoint(
        clientX,
        clientY,
        img.getBoundingClientRect(),
        frame.width,
        frame.height
      )
    },
    [frame]
  )

  const flushWheel = useCallback(() => {
    wheelTimerRef.current = null
    const pending = wheelPendingRef.current
    if (!pending) return
    wheelPendingRef.current = null
    void browserAction({
      action: "mouse",
      tabId,
      kind: "wheel",
      x: pending.x,
      y: pending.y,
      deltaX: pending.dx,
      deltaY: pending.dy,
    })
      .then(() => scheduleQuickRefresh(180))
      .catch(() => undefined)
  }, [scheduleQuickRefresh, tabId])

  const queueWheel = useCallback(
    (x: number, y: number, dx: number, dy: number) => {
      const prev = wheelPendingRef.current
      wheelPendingRef.current = prev
        ? { x, y, dx: prev.dx + dx, dy: prev.dy + dy }
        : { x, y, dx, dy }
      if (wheelTimerRef.current === null) {
        wheelTimerRef.current = window.setTimeout(flushWheel, 90)
      }
    },
    [flushWheel]
  )

  const handlePointerDown = (e: PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return
    e.currentTarget.setPointerCapture(e.pointerId)
    pointerRef.current = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastY: e.clientY,
      moved: false,
    }
  }

  const handlePointerMove = (e: PointerEvent<HTMLImageElement>) => {
    const p = pointerRef.current
    if (!p || p.id !== e.pointerId) return
    const dist = Math.hypot(e.clientX - p.startX, e.clientY - p.startY)
    if (dist >= TAP_SLOP_PX) {
      p.moved = true
    }
    if (p.moved && e.pointerType !== "mouse") {
      const dy = (p.lastY - e.clientY) * 2.2
      p.lastY = e.clientY
      const pt = mapPoint(e.clientX, e.clientY)
      if (pt && Math.abs(dy) >= 2) {
        queueWheel(pt.x, pt.y, 0, dy)
      }
    }
  }

  const handlePointerUp = (e: PointerEvent<HTMLImageElement>) => {
    const p = pointerRef.current
    if (!p || p.id !== e.pointerId) return
    pointerRef.current = null
    if (p.moved) return
    const pt = mapPoint(e.clientX, e.clientY)
    if (!pt) return
    void browserAction({
      action: "mouse",
      tabId,
      kind: "click",
      x: pt.x,
      y: pt.y,
    })
      .then(() => scheduleQuickRefresh(260))
      .catch(() => undefined)
  }

  const handleWheel = (e: WheelEvent<HTMLImageElement>) => {
    const pt = mapPoint(e.clientX, e.clientY)
    if (!pt) return
    e.preventDefault()
    queueWheel(pt.x, pt.y, e.deltaX, e.deltaY)
  }

  const sendInput = useCallback(
    (payload: { text?: string; key?: string }) => {
      void browserAction({
        action: "input",
        tabId,
        ...payload,
      })
        .then(() => scheduleQuickRefresh(220))
        .catch(() => undefined)
    },
    [scheduleQuickRefresh, tabId]
  )

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-background">
      {/* 宿主 CEF 真实画面 */}
      <div className="relative flex min-h-0 flex-1 items-start justify-center overflow-auto bg-muted/20">
        {frame ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            ref={imgRef}
            src={frame.dataUrl}
            alt={frame.title || url}
            draggable={false}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={() => {
              pointerRef.current = null
            }}
            onWheel={handleWheel}
            className="max-h-full w-full cursor-pointer select-none object-contain touch-none"
          />
        ) : error ? (
          <div className="m-4 rounded border border-destructive/30 bg-destructive/5 px-3 py-2 font-mono text-xs text-destructive">
            {error}
          </div>
        ) : null}
      </div>

      {/* 底部轻量文本/回车输入条 */}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const text = inputText
          setInputText("")
          sendInput({ text: text || undefined, key: "Enter" })
        }}
        className="flex items-center gap-1.5 border-t border-border/60 bg-background px-2 py-1.5"
      >
        <input
          type="text"
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          placeholder={t("remoteInputPlaceholder")}
          aria-label={t("remoteInputPlaceholder")}
          className="h-7 min-w-0 flex-1 rounded-md border border-border bg-muted/40 px-2.5 text-xs text-foreground outline-none focus:border-primary/60 focus:bg-background"
        />
        <button
          type="button"
          title={t("remoteBackspace")}
          aria-label={t("remoteBackspace")}
          onClick={() => sendInput({ key: "Backspace" })}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Delete className="size-3.5" />
        </button>
        <button
          type="submit"
          title={t("remoteSendEnter")}
          aria-label={t("remoteSendEnter")}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-primary text-primary-foreground hover:bg-primary/90"
        >
          <CornerDownLeft className="size-3.5" />
        </button>
      </form>
    </div>
  )
}
