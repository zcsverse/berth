"use client"

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
} from "react"
import { CornerDownLeft, Delete, Keyboard, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { updateBrowserTabMeta } from "./browser-actions"

/** 判定为轻触点击而非拖动滚动的最大位移（像素）。 */
const TAP_SLOP_PX = 8
/** 鼠标移动事件节流间隔（ms），约 30Hz，兼顾 hover/拖拽流畅度与带宽。 */
const MOVE_THROTTLE_MS = 32
/** 容器尺寸变化防抖（ms），避免拖动窗口时高频重启 Screencast。 */
const RESIZE_DEBOUNCE_MS = 160

/**
 * 将 `object-contain` 图像内的屏幕指针坐标映射到宿主网页逻辑视口坐标。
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

export interface ParsedBrowserStreamFrame {
  width: number
  height: number
  url: string
  title: string
  mime: string
  bytes: Uint8Array
}

/**
 * 解包服务端二进制帧：`[u32 BE header_len][UTF-8 JSON header][原始图像字节]`。
 */
export function parseBrowserStreamFrame(
  buffer: ArrayBuffer
): ParsedBrowserStreamFrame | null {
  if (buffer.byteLength < 5) return null
  const view = new DataView(buffer)
  const headerLen = view.getUint32(0, false)
  if (headerLen === 0 || 4 + headerLen > buffer.byteLength) return null
  try {
    const headerBytes = new Uint8Array(buffer, 4, headerLen)
    const header = JSON.parse(new TextDecoder().decode(headerBytes)) as {
      w?: number
      h?: number
      url?: string
      title?: string
      mime?: string
    }
    const bytes = new Uint8Array(buffer, 4 + headerLen)
    if (bytes.byteLength === 0) return null
    return {
      width: typeof header.w === "number" && header.w > 0 ? header.w : 1280,
      height: typeof header.h === "number" && header.h > 0 ? header.h : 800,
      url: typeof header.url === "string" ? header.url : "",
      title: typeof header.title === "string" ? header.title : "",
      mime: typeof header.mime === "string" ? header.mime : "image/jpeg",
      bytes,
    }
  } catch {
    return null
  }
}

function cdpModifiers(e: {
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
}): number {
  return (
    (e.altKey ? 1 : 0) |
    (e.ctrlKey ? 2 : 0) |
    (e.metaKey ? 4 : 0) |
    (e.shiftKey ? 8 : 0)
  )
}

function cdpMouseButton(button: number): string {
  switch (button) {
    case 0:
      return "left"
    case 1:
      return "middle"
    case 2:
      return "right"
    default:
      return "none"
  }
}

function buildStreamWsUrl(
  tabId: string,
  url: string,
  width: number,
  height: number,
  dpr: number
): string {
  const origin = window.location.origin.replace(/^http/, "ws")
  const params = new URLSearchParams({
    tab: tabId,
    w: String(Math.max(320, Math.round(width))),
    h: String(Math.max(240, Math.round(height))),
    dpr: String(Math.min(2, Math.max(1, Number(dpr.toFixed(2))))),
  })
  if (url) {
    params.set("url", url)
  }
  return `${origin}/__berth/browser-stream?${params.toString()}`
}

interface RemoteBrowserCanvasProps {
  tabId: string
  url: string
  active: boolean
  /** 外部导航/刷新递增该序号以立即补抓新帧。 */
  refreshSignal: number
}

/**
 * 远程浏览器实时投屏视图：
 * - 通过 `/__berth/browser-stream` 专用 WebSocket 接收宿主推来的二进制画面帧；
 * - 动态将远程容器逻辑尺寸与 DPR 同步给宿主，消除留白与模糊；
 * - 电脑端直接透传鼠标/滚轮/键盘/中文 IME；触屏端提供按需唤起的软键盘悬浮入口。
 */
export function RemoteBrowserCanvas({
  tabId,
  url,
  active,
  refreshSignal,
}: RemoteBrowserCanvasProps) {
  const t = useTranslations("Browser")
  const [error, setError] = useState<string | null>(null)
  const [isTouchDevice, setIsTouchDevice] = useState(false)
  const [touchInputOpen, setTouchInputOpen] = useState(false)
  const [touchInputText, setTouchInputText] = useState("")

  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const imeInputRef = useRef<HTMLInputElement | null>(null)
  const touchInputRef = useRef<HTMLInputElement | null>(null)

  const wsRef = useRef<WebSocket | null>(null)
  const reconnectTimerRef = useRef<number | null>(null)
  const resizeTimerRef = useRef<number | null>(null)
  const urlRef = useRef(url)
  urlRef.current = url

  // 最新一帧的逻辑尺寸（用于坐标映射与绘制）
  const frameSizeRef = useRef<{ width: number; height: number } | null>(null)
  const lastBitmapRef = useRef<ImageBitmap | null>(null)
  const pendingFrameRef = useRef<ParsedBrowserStreamFrame | null>(null)
  const decodingRef = useRef(false)
  const lastMetaRef = useRef<{ url: string; title: string }>({
    url: "",
    title: "",
  })

  // 输入交互状态
  const composingRef = useRef(false)
  const lastMoveAtRef = useRef(0)
  const touchGestureRef = useRef<{
    id: number
    startX: number
    startY: number
    lastX: number
    lastY: number
    moved: boolean
  } | null>(null)

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return
    const mq = window.matchMedia("(pointer: coarse)")
    const sync = () => setIsTouchDevice(mq.matches)
    sync()
    mq.addEventListener?.("change", sync)
    return () => mq.removeEventListener?.("change", sync)
  }, [])

  const sendControl = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(payload))
    } catch {
      // 断线中忽略，重连后自动恢复
    }
  }, [])

  /** 按容器实际尺寸与 DPR 把最新 ImageBitmap 居中绘制到 Canvas。 */
  const drawBitmap = useCallback((bitmap: ImageBitmap) => {
    const canvas = canvasRef.current
    const container = containerRef.current
    if (!canvas || !container) return
    const rect = container.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const pixelW = Math.max(1, Math.round(rect.width * dpr))
    const pixelH = Math.max(1, Math.round(rect.height * dpr))
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW
      canvas.height = pixelH
    }
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    ctx.clearRect(0, 0, pixelW, pixelH)

    const boxRatio = pixelW / pixelH
    const imgRatio = bitmap.width / bitmap.height
    let drawW = pixelW
    let drawH = pixelH
    let offsetX = 0
    let offsetY = 0
    if (boxRatio > imgRatio) {
      drawW = Math.round(pixelH * imgRatio)
      offsetX = Math.round((pixelW - drawW) / 2)
    } else if (boxRatio < imgRatio) {
      drawH = Math.round(pixelW / imgRatio)
      offsetY = Math.round((pixelH - drawH) / 2)
    }
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = "high"
    ctx.drawImage(bitmap, offsetX, offsetY, drawW, drawH)
  }, [])

  /** 串行解码最新帧：解码期间若收到更新帧直接跳帧，杜绝卡顿积压。 */
  const pumpFrameDecode = useCallback(() => {
    if (decodingRef.current) return
    decodingRef.current = true
    void (async () => {
      try {
        while (pendingFrameRef.current) {
          const next = pendingFrameRef.current
          pendingFrameRef.current = null
          const blobBytes = new Uint8Array(next.bytes.byteLength)
          blobBytes.set(next.bytes)
          const blob = new Blob([blobBytes], { type: next.mime })
          try {
            const bitmap = await createImageBitmap(blob)
            const prev = lastBitmapRef.current
            lastBitmapRef.current = bitmap
            frameSizeRef.current = { width: next.width, height: next.height }
            drawBitmap(bitmap)
            prev?.close()
          } catch {
            // 忽略单帧解码异常，继续处理下一帧
          }
        }
      } finally {
        decodingRef.current = false
      }
    })()
  }, [drawBitmap])

  // WebSocket 生命周期：活跃且前台时建连，后台或失活断开，断线自动重连
  useEffect(() => {
    if (!active) return
    let disposed = false
    let attempt = 0

    const closeSocket = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      const ws = wsRef.current
      wsRef.current = null
      if (ws) {
        ws.onopen = null
        ws.onmessage = null
        ws.onerror = null
        ws.onclose = null
        if (
          ws.readyState === WebSocket.OPEN ||
          ws.readyState === WebSocket.CONNECTING
        ) {
          ws.close()
        }
      }
    }

    const connect = () => {
      if (disposed || document.hidden) return
      closeSocket()
      const rect = containerRef.current?.getBoundingClientRect()
      const w = rect && rect.width >= 320 ? rect.width : window.innerWidth
      const h =
        rect && rect.height >= 240 ? rect.height : window.innerHeight - 96
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const wsUrl = buildStreamWsUrl(tabId, urlRef.current, w, h, dpr)
      const ws = new WebSocket(wsUrl)
      ws.binaryType = "arraybuffer"
      wsRef.current = ws

      ws.onopen = () => {
        if (disposed) {
          ws.close()
          return
        }
        attempt = 0
        setError(null)
      }

      ws.onmessage = (event) => {
        if (disposed || !(event.data instanceof ArrayBuffer)) return
        const parsed = parseBrowserStreamFrame(event.data)
        if (!parsed) return
        setError(null)
        if (
          (parsed.url && parsed.url !== lastMetaRef.current.url) ||
          (parsed.title && parsed.title !== lastMetaRef.current.title)
        ) {
          lastMetaRef.current = { url: parsed.url, title: parsed.title }
          updateBrowserTabMeta(tabId, {
            url: parsed.url || undefined,
            title: parsed.title || undefined,
          })
        }
        pendingFrameRef.current = parsed
        pumpFrameDecode()
      }

      ws.onerror = () => {
        if (!disposed && !frameSizeRef.current) {
          setError("browser stream disconnected")
        }
      }

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null
        }
        if (disposed || document.hidden) return
        const delay = Math.min(4000, 400 * 2 ** Math.min(attempt, 4))
        attempt += 1
        reconnectTimerRef.current = window.setTimeout(connect, delay)
      }
    }

    connect()

    const onVisibility = () => {
      if (document.hidden) {
        closeSocket()
      } else {
        attempt = 0
        connect()
      }
    }
    document.addEventListener("visibilitychange", onVisibility)

    return () => {
      disposed = true
      document.removeEventListener("visibilitychange", onVisibility)
      closeSocket()
    }
  }, [active, pumpFrameDecode, tabId])

  // 组件卸载时释放缓存的 ImageBitmap
  useEffect(() => {
    return () => {
      lastBitmapRef.current?.close()
      lastBitmapRef.current = null
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
      }
    }
  }, [])

  // 监听容器尺寸变化：即时重绘当前帧 + 防抖通知宿主同步视口与 Screencast 分辨率
  useEffect(() => {
    const container = containerRef.current
    if (!container || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const { width, height } = entry.contentRect
      if (width < 4 || height < 4) return
      if (lastBitmapRef.current) {
        drawBitmap(lastBitmapRef.current)
      }
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
      }
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null
        const dpr = Math.min(window.devicePixelRatio || 1, 2)
        sendControl({
          type: "resize",
          width: Math.round(width),
          height: Math.round(height),
          dpr,
        })
      }, RESIZE_DEBOUNCE_MS)
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [drawBitmap, sendControl])

  useEffect(() => {
    if (refreshSignal > 0 && active) {
      sendControl({ type: "refresh" })
    }
  }, [active, refreshSignal, sendControl])

  /** 将屏幕指针坐标映射为宿主网页逻辑视口坐标。 */
  const mapPoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current
      const size = frameSizeRef.current
      if (!canvas || !size) return null
      return mapContainPoint(
        clientX,
        clientY,
        canvas.getBoundingClientRect(),
        size.width,
        size.height
      )
    },
    []
  )

  const focusKeyboardBridge = useCallback(() => {
    if (!isTouchDevice) {
      imeInputRef.current?.focus({ preventScroll: true })
    }
  }, [isTouchDevice])

  const handlePointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    focusKeyboardBridge()
    if (e.pointerType !== "mouse") {
      e.currentTarget.setPointerCapture(e.pointerId)
      touchGestureRef.current = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
      }
      return
    }
    const pt = mapPoint(e.clientX, e.clientY)
    if (!pt) return
    e.currentTarget.setPointerCapture(e.pointerId)
    sendControl({
      type: "mouse",
      kind: "down",
      x: pt.x,
      y: pt.y,
      button: cdpMouseButton(e.button),
      buttons: e.buttons,
      clickCount: Math.max(1, e.detail || 1),
      modifiers: cdpModifiers(e),
    })
  }

  const handlePointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "mouse") {
      const g = touchGestureRef.current
      if (!g || g.id !== e.pointerId) return
      const dist = Math.hypot(e.clientX - g.startX, e.clientY - g.startY)
      if (dist >= TAP_SLOP_PX) g.moved = true
      if (g.moved) {
        const dx = (g.lastX - e.clientX) * 1.8
        const dy = (g.lastY - e.clientY) * 1.8
        g.lastX = e.clientX
        g.lastY = e.clientY
        const pt = mapPoint(e.clientX, e.clientY)
        if (pt && (Math.abs(dx) >= 1 || Math.abs(dy) >= 1)) {
          sendControl({
            type: "mouse",
            kind: "wheel",
            x: pt.x,
            y: pt.y,
            deltaX: dx,
            deltaY: dy,
          })
        }
      }
      return
    }
    const now = performance.now()
    if (now - lastMoveAtRef.current < MOVE_THROTTLE_MS && e.buttons === 0) {
      return
    }
    lastMoveAtRef.current = now
    const pt = mapPoint(e.clientX, e.clientY)
    if (!pt) return
    sendControl({
      type: "mouse",
      kind: "move",
      x: pt.x,
      y: pt.y,
      button: e.buttons > 0 ? "left" : "none",
      buttons: e.buttons,
      modifiers: cdpModifiers(e),
    })
  }

  const handlePointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "mouse") {
      const g = touchGestureRef.current
      if (!g || g.id !== e.pointerId) return
      touchGestureRef.current = null
      if (g.moved) return
      const pt = mapPoint(e.clientX, e.clientY)
      if (!pt) return
      sendControl({
        type: "mouse",
        kind: "click",
        x: pt.x,
        y: pt.y,
        button: "left",
        clickCount: 1,
      })
      return
    }
    const pt = mapPoint(e.clientX, e.clientY)
    if (!pt) return
    sendControl({
      type: "mouse",
      kind: "up",
      x: pt.x,
      y: pt.y,
      button: cdpMouseButton(e.button),
      buttons: e.buttons,
      clickCount: Math.max(1, e.detail || 1),
      modifiers: cdpModifiers(e),
    })
  }

  const handleWheel = (e: WheelEvent<HTMLCanvasElement>) => {
    const pt = mapPoint(e.clientX, e.clientY)
    if (!pt) return
    e.preventDefault()
    sendControl({
      type: "mouse",
      kind: "wheel",
      x: pt.x,
      y: pt.y,
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      modifiers: cdpModifiers(e),
    })
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // 组合输入法（中文/日文选词）交由 compositionend 统一 insertText
    if (
      composingRef.current ||
      e.nativeEvent.isComposing ||
      e.key === "Process"
    ) {
      return
    }
    // 粘贴交由 onPaste 读取剪贴板文本
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
      return
    }
    e.preventDefault()
    const printable = e.key.length === 1 ? e.key : undefined
    sendControl({
      type: "key",
      kind: "down",
      key: e.key,
      code: e.code,
      text: printable,
      modifiers: cdpModifiers(e),
      vk: e.keyCode || 0,
    })
  }

  const handleKeyUp = (e: KeyboardEvent<HTMLInputElement>) => {
    if (
      composingRef.current ||
      e.nativeEvent.isComposing ||
      e.key === "Process"
    ) {
      return
    }
    e.preventDefault()
    sendControl({
      type: "key",
      kind: "up",
      key: e.key,
      code: e.code,
      modifiers: cdpModifiers(e),
      vk: e.keyCode || 0,
    })
  }

  const handleCompositionStart = () => {
    composingRef.current = true
  }

  const handleCompositionEnd = (e: CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false
    const text = e.data || e.currentTarget.value
    e.currentTarget.value = ""
    if (text) {
      sendControl({ type: "insertText", text })
    }
  }

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text")
    if (text) {
      e.preventDefault()
      sendControl({ type: "insertText", text })
    }
  }

  return (
    <div
      ref={containerRef}
      className="relative flex h-full min-h-0 w-full items-center justify-center overflow-hidden bg-background"
    >
      {/* 透明键盘/IME 代理输入框：桌面端点击画布后无感知接管键盘与中文输入法 */}
      <input
        ref={imeInputRef}
        type="text"
        tabIndex={-1}
        aria-hidden="true"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onPaste={handlePaste}
        onChange={(e) => {
          if (!composingRef.current && e.currentTarget.value) {
            e.currentTarget.value = ""
          }
        }}
        className="pointer-events-none fixed left-0 top-0 h-0 w-0 opacity-0"
      />

      <canvas
        ref={canvasRef}
        // 默认动作会把焦点移走，键盘输入就到不了上面的代理输入框
        onMouseDown={(e) => e.preventDefault()}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          touchGestureRef.current = null
        }}
        onContextMenu={(e) => e.preventDefault()}
        onWheel={handleWheel}
        className="h-full w-full select-none touch-none"
      />

      {error && !frameSizeRef.current && (
        <div className="pointer-events-none absolute rounded border border-destructive/30 bg-background/95 px-3 py-2 font-mono text-xs text-destructive shadow-sm">
          {error}
        </div>
      )}

      {/* 仅触屏设备提供按需唤起的软键盘悬浮入口，桌面端不占空间 */}
      {isTouchDevice && !touchInputOpen && (
        <button
          type="button"
          title={t("remoteInputPlaceholder")}
          aria-label={t("remoteInputPlaceholder")}
          onClick={() => {
            setTouchInputOpen(true)
            window.requestAnimationFrame(() => {
              touchInputRef.current?.focus()
            })
          }}
          className="absolute bottom-3 right-3 flex h-9 w-9 items-center justify-center rounded-full border border-border/80 bg-background/85 text-foreground shadow-md backdrop-blur-sm active:scale-95"
        >
          <Keyboard className="size-4" />
        </button>
      )}

      {isTouchDevice && touchInputOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const text = touchInputText
            setTouchInputText("")
            if (text) {
              sendControl({ type: "insertText", text })
            }
            sendControl({
              type: "key",
              kind: "down",
              key: "Enter",
              code: "Enter",
              text: "\r",
              vk: 13,
            })
            sendControl({
              type: "key",
              kind: "up",
              key: "Enter",
              code: "Enter",
              vk: 13,
            })
          }}
          className="absolute inset-x-2 bottom-2 flex items-center gap-1.5 rounded-lg border border-border bg-background/95 p-1.5 shadow-lg backdrop-blur-sm"
        >
          <input
            ref={touchInputRef}
            type="text"
            value={touchInputText}
            onChange={(e) => setTouchInputText(e.target.value)}
            placeholder={t("remoteInputPlaceholder")}
            aria-label={t("remoteInputPlaceholder")}
            className="h-8 min-w-0 flex-1 rounded-md border border-border bg-muted/40 px-2.5 text-sm text-foreground outline-none focus:border-primary/60 focus:bg-background"
          />
          <button
            type="button"
            title={t("remoteBackspace")}
            aria-label={t("remoteBackspace")}
            onClick={() => {
              sendControl({
                type: "key",
                kind: "down",
                key: "Backspace",
                code: "Backspace",
                vk: 8,
              })
              sendControl({
                type: "key",
                kind: "up",
                key: "Backspace",
                code: "Backspace",
                vk: 8,
              })
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Delete className="size-4" />
          </button>
          <button
            type="submit"
            title={t("remoteSendEnter")}
            aria-label={t("remoteSendEnter")}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-primary text-primary-foreground hover:bg-primary/90"
          >
            <CornerDownLeft className="size-4" />
          </button>
          <button
            type="button"
            aria-label="Close"
            onClick={() => setTouchInputOpen(false)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </form>
      )}
    </div>
  )
}
