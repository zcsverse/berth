"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import type { PDFDocumentProxy } from "pdfjs-dist"
import {
  HIGHLIGHTER_OPACITY,
  inkStorageChanges,
  inkStrokeHit,
  inkStrokePath,
  installInkOwnership,
  type InkStroke,
  type InkTool,
} from "@/lib/pdf/pdf-ink"

/**
 * PDF 手写层：每页一个 SVG 叠在页面上，笔迹用 PDF 坐标存、按页面视口变换画出来，
 * 缩放不用重算。输入规则（同 CETPath）：
 * - 用过手写笔之后，手指只拖动页面；笔落下期间的触摸当手掌，一律不理。
 * - 没见过笔的设备（只有手指或鼠标）照旧用手指 / 鼠标写。
 */

type PageView = {
  id: number
  div: HTMLDivElement
  viewport: {
    width: number
    height: number
    scale: number
    rotation: number
    convertToPdfPoint(x: number, y: number): number[]
    clone(params: { scale: number }): { transform: number[] }
  }
}
type Viewer = { getPageView(index: number): PageView | undefined }
/** 放大后 pdf.js 另画的高清局部（PDFPageDetailView）也发渲染事件，它没有 viewport，指回所属页面。 */
type RenderSource = PageView | { pageView: PageView }
type EventBus = {
  on(name: string, listener: (event: { source: RenderSource }) => void): void
  off(name: string, listener: (event: { source: RenderSource }) => void): void
}

export type InkMode = InkTool | "eraser"

type Op =
  | { kind: "add"; page: number; stroke: InkStroke }
  | { kind: "erase"; page: number; strokes: InkStroke[] }

const SVG_NS = "http://www.w3.org/2000/svg"
/** 橡皮半径（屏幕 CSS 像素） */
const ERASER_RADIUS = 10
/** 笔抬起后这么久内落下的触摸也当手掌 */
const PALM_GRACE_MS = 400
const STYLUS_SEEN_KEY = "berth.pdfInk.stylusSeen"

function readStylusSeen(): boolean {
  try {
    return localStorage.getItem(STYLUS_SEEN_KEY) === "1"
  } catch {
    return false
  }
}

function rememberStylusSeen() {
  try {
    localStorage.setItem(STYLUS_SEEN_KEY, "1")
  } catch {
    // 存不下只影响下次：用笔前手指仍会落墨
  }
}

export function usePdfInk(pdfDoc: PDFDocumentProxy | null) {
  const [inking, setInking] = useState(false)
  const [mode, setMode] = useState<InkMode>("pen")
  const [color, setColor] = useState("#111827")
  const [width, setWidth] = useState(1.2)
  const [history, setHistory] = useState({ undo: 0, redo: 0 })
  const [changeRevision, setChangeRevision] = useState(0)
  const [host, setHost] = useState<{
    viewer: Viewer
    container: HTMLElement
  } | null>(null)

  const pagesRef = useRef(new Map<number, InkStroke[]>())
  const originalRef = useRef(new Map<number, InkStroke[]>())
  const svgsRef = useRef(new Map<number, SVGSVGElement>())
  const pathCache = useRef(new WeakMap<InkStroke, string>())
  const undoRef = useRef<Op[]>([])
  const redoRef = useRef<Op[]>([])
  const revisionRef = useRef(0)
  const savedRevisionRef = useRef(0)
  const stylusSeenRef = useRef(readStylusSeen())
  const settingsRef = useRef({ mode, color, width })
  settingsRef.current = { mode, color, width }

  // 换文档（含外部改动后重新加载）就整套重来；自己写回不重载，内存里的文档与笔迹仍对得上
  useEffect(() => {
    pagesRef.current = new Map()
    originalRef.current = new Map()
    svgsRef.current = new Map()
    undoRef.current = []
    redoRef.current = []
    revisionRef.current = 0
    savedRevisionRef.current = 0
    setHistory({ undo: 0, redo: 0 })
    setChangeRevision(0)
  }, [pdfDoc])

  const syncHistory = useCallback(() => {
    revisionRef.current += 1
    setChangeRevision(revisionRef.current)
    setHistory({ undo: undoRef.current.length, redo: redoRef.current.length })
  }, [])

  const strokeElement = useCallback((stroke: InkStroke) => {
    let d = pathCache.current.get(stroke)
    if (d === undefined) {
      d = inkStrokePath(stroke)
      pathCache.current.set(stroke, d)
    }
    const path = document.createElementNS(SVG_NS, "path")
    path.setAttribute("d", d)
    path.setAttribute("fill", stroke.color)
    if (stroke.tool === "highlighter")
      path.setAttribute("fill-opacity", String(HIGHLIGHTER_OPACITY))
    return path
  }, [])

  const renderPage = useCallback(
    (page: number) => {
      const svg = svgsRef.current.get(page)
      const group = svg?.firstElementChild
      if (!group) return
      group.replaceChildren(
        ...(pagesRef.current.get(page) ?? []).map(strokeElement)
      )
    },
    [strokeElement]
  )

  /** 页面（重新）渲染后把它的 SVG 挂回去：pdf.js 重置页面时会清掉 `.page` 里的所有子节点。 */
  const mountPage = useCallback(
    (pageView: PageView) => {
      if (!pdfDoc) return
      const page = pageView.id - 1
      let svg = svgsRef.current.get(page)
      if (!svg) {
        svg = document.createElementNS(SVG_NS, "svg")
        svg.classList.add("berth-pdf-ink")
        svg.append(document.createElementNS(SVG_NS, "g"))
        svgsRef.current.set(page, svg)
      }
      const base = pageView.viewport.clone({ scale: 1 })
      const { width: w, height: h, scale } = pageView.viewport
      svg.setAttribute("viewBox", `0 0 ${w / scale} ${h / scale}`)
      svg.firstElementChild!.setAttribute(
        "transform",
        `matrix(${base.transform.join(" ")})`
      )
      if (svg.parentNode !== pageView.div) pageView.div.append(svg)
      if (pagesRef.current.has(page)) return
      void installInkOwnership(pdfDoc)
        .pageInk(page)
        .then((strokes) => {
          if (pagesRef.current.has(page)) return
          originalRef.current.set(page, strokes)
          pagesRef.current.set(page, strokes)
          renderPage(page)
        })
    },
    [pdfDoc, renderPage]
  )

  /** 由 viewer 建好后调用；返回解绑函数。 */
  const attach = useCallback(
    (viewer: Viewer, eventBus: EventBus, container: HTMLElement) => {
      const onPage = ({ source }: { source: RenderSource }) =>
        mountPage("pageView" in source ? source.pageView : source)
      eventBus.on("pagerender", onPage)
      eventBus.on("pagerendered", onPage)
      setHost({ viewer, container })
      return () => {
        eventBus.off("pagerender", onPage)
        eventBus.off("pagerendered", onPage)
        setHost(null)
      }
    },
    [mountPage]
  )

  const apply = useCallback(
    (op: Op, reverse: boolean) => {
      const list = pagesRef.current.get(op.page) ?? []
      const removing = (op.kind === "add") === reverse
      const strokes = op.kind === "add" ? [op.stroke] : op.strokes
      pagesRef.current.set(
        op.page,
        removing
          ? list.filter((stroke) => !strokes.includes(stroke))
          : [...list, ...strokes]
      )
      renderPage(op.page)
    },
    [renderPage]
  )

  const record = useCallback(
    (op: Op) => {
      undoRef.current.push(op)
      redoRef.current = []
      syncHistory()
    },
    [syncHistory]
  )

  const undo = useCallback(() => {
    const op = undoRef.current.pop()
    if (!op) return
    apply(op, true)
    redoRef.current.push(op)
    syncHistory()
  }, [apply, syncHistory])

  const redo = useCallback(() => {
    const op = redoRef.current.pop()
    if (!op) return
    apply(op, false)
    undoRef.current.push(op)
    syncHistory()
  }, [apply, syncHistory])

  // 手写时的输入：笔 / 鼠标 / （没见过笔时的）手指写字或擦除，手指拖动页面，手掌不理
  useEffect(() => {
    if (!inking || !host) return
    const { viewer, container } = host
    type Draw = {
      id: number
      touch: boolean
      page: number
      view: PageView
      stroke: InkStroke | null
      erased: InkStroke[]
      live: SVGPathElement | null
      frame: number
    }
    let draw: Draw | null = null
    let pan: {
      id: number
      x: number
      y: number
      top: number
      left: number
      moved: boolean
    } | null = null
    const PAN_SLOP_PX = 8
    const palms = new Set<number>()
    let penUpAt = 0

    const toPdf = (view: PageView, event: PointerEvent) => {
      const rect = view.div.getBoundingClientRect()
      const { width: w, height: h } = view.viewport
      return view.viewport.convertToPdfPoint(
        ((event.clientX - rect.left) * w) / rect.width,
        ((event.clientY - rect.top) * h) / rect.height
      )
    }

    const extend = (event: PointerEvent) => {
      if (!draw) return
      const events = event.getCoalescedEvents?.() ?? []
      for (const sample of events.length ? events : [event]) {
        const [x, y] = toPdf(draw.view, sample)
        if (draw.stroke) {
          const pressure =
            sample.pointerType === "pen" && sample.pressure > 0
              ? sample.pressure
              : 0.5
          draw.stroke.points.push(x, y, pressure)
          continue
        }
        const radius = ERASER_RADIUS / draw.view.viewport.scale
        const list = pagesRef.current.get(draw.page) ?? []
        const hit = list.filter((stroke) => inkStrokeHit(stroke, x, y, radius))
        if (hit.length) {
          pagesRef.current.set(
            draw.page,
            list.filter((stroke) => !hit.includes(stroke))
          )
          draw.erased.push(...hit)
          renderPage(draw.page)
        }
      }
      if (draw.stroke && draw.live && !draw.frame) {
        const current = draw
        current.frame = requestAnimationFrame(() => {
          current.frame = 0
          if (current.stroke && current.live)
            current.live.setAttribute("d", inkStrokePath(current.stroke))
        })
      }
    }

    const finish = () => {
      if (!draw) return
      const done = draw
      draw = null
      cancelAnimationFrame(done.frame)
      done.live?.remove()
      if (done.stroke) {
        // 起笔时建实时路径缓存的是空轮廓，收笔后按完整笔迹重算
        pathCache.current.delete(done.stroke)
        const op: Op = { kind: "add", page: done.page, stroke: done.stroke }
        apply(op, false)
        record(op)
      } else if (done.erased.length) {
        record({ kind: "erase", page: done.page, strokes: done.erased })
      }
    }

    const onDown = (event: PointerEvent) => {
      if (event.pointerType === "pen") {
        if (!stylusSeenRef.current) rememberStylusSeen()
        stylusSeenRef.current = true
        // 还没见过笔时手掌先着屏、已经落了墨：这一笔作废
        if (draw?.touch) {
          cancelAnimationFrame(draw.frame)
          draw.live?.remove()
          if (draw.erased.length) {
            pagesRef.current.set(draw.page, [
              ...(pagesRef.current.get(draw.page) ?? []),
              ...draw.erased,
            ])
            renderPage(draw.page)
          }
          palms.add(draw.id)
          draw = null
        }
        // 手掌先着屏、已经开始拖：撤回这次拖动
        if (pan) {
          container.scrollTop = pan.top
          container.scrollLeft = pan.left
          palms.add(pan.id)
          pan = null
        }
      } else if (event.pointerType === "touch" && stylusSeenRef.current) {
        event.preventDefault()
        event.stopPropagation()
        if (draw || pan || performance.now() - penUpAt < PALM_GRACE_MS) {
          palms.add(event.pointerId)
          return
        }
        pan = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          top: container.scrollTop,
          left: container.scrollLeft,
          moved: false,
        }
        return
      }
      if (event.pointerType === "pen") {
        event.preventDefault()
      }
      if (draw || (event.pointerType === "mouse" && event.button !== 0)) return
      const pageElement = (event.target as Element | null)?.closest?.(
        ".page[data-page-number]"
      )
      const view = pageElement
        ? viewer.getPageView(
            Number(pageElement.getAttribute("data-page-number")) - 1
          )
        : undefined
      if (!view || !pagesRef.current.has(view.id - 1)) return
      event.preventDefault()
      event.stopPropagation()
      const { mode, color, width } = settingsRef.current
      const page = view.id - 1
      draw = {
        id: event.pointerId,
        touch: event.pointerType === "touch",
        page,
        view,
        stroke: null,
        erased: [],
        live: null,
        frame: 0,
      }
      if (mode !== "eraser") {
        draw.stroke = {
          tool: mode,
          color: mode === "highlighter" ? "#facc15" : color,
          width: mode === "highlighter" ? width * 8 : width,
          points: [],
        }
        draw.live = strokeElement(draw.stroke)
        svgsRef.current.get(page)?.firstElementChild?.append(draw.live)
      }
      extend(event)
    }

    const onMove = (event: PointerEvent) => {
      if (pan && event.pointerId === pan.id) {
        event.preventDefault()
        event.stopPropagation()
        const dx = event.clientX - pan.x
        const dy = event.clientY - pan.y
        if (!pan.moved && Math.hypot(dx, dy) < PAN_SLOP_PX) return
        pan.moved = true
        container.scrollTop = pan.top - dy
        container.scrollLeft = pan.left - dx
        return
      }
      if (draw && event.pointerId === draw.id) {
        event.preventDefault()
        event.stopPropagation()
        extend(event)
      }
    }

    const onUp = (event: PointerEvent) => {
      palms.delete(event.pointerId)
      if (pan && event.pointerId === pan.id) pan = null
      if (draw && event.pointerId === draw.id) {
        if (event.pointerType === "pen") penUpAt = performance.now()
        finish()
      }
    }

    // iOS Safari 等在已有横/纵向滚动条的容器上，仅靠 touch-action: none 仍会触发原生滚动，
    // 手写期间显式阻止 touchmove 默认行为，所有滚动由上面的受控 pan 接管。
    const onTouchMove = (event: TouchEvent) => {
      event.preventDefault()
    }

    // 手写时整个阅读区不让浏览器自己滚动 / 选字 / 弹放大镜，滚动由上面的手指拖动接管
    container.classList.add("berth-pdf-inking")
    container.addEventListener("touchmove", onTouchMove, { passive: false })
    container.addEventListener("pointerdown", onDown, true)
    container.addEventListener("pointermove", onMove, true)
    window.addEventListener("pointerup", onUp, true)
    window.addEventListener("pointercancel", onUp, true)
    return () => {
      finish()
      container.classList.remove("berth-pdf-inking")
      container.removeEventListener("touchmove", onTouchMove)
      container.removeEventListener("pointerdown", onDown, true)
      container.removeEventListener("pointermove", onMove, true)
      window.removeEventListener("pointerup", onUp, true)
      window.removeEventListener("pointercancel", onUp, true)
    }
  }, [apply, host, inking, record, renderPage, strokeElement])

  /**
   * 手写改动写进 pdf.js 的批注存储，返回整份新 PDF、对应 revision 与 `keep`（打开时的原文件长度：
   * pdf.js 增量保存在原文件之后续写，前这么多字节不变）；无未保存改动返回 null。
   */
  const serialize = useCallback(async () => {
    if (!pdfDoc || revisionRef.current === savedRevisionRef.current) return null
    const revision = revisionRef.current
    const storage = pdfDoc.annotationStorage
    const changes = inkStorageChanges(originalRef.current, pagesRef.current)
    const keys = changes.map((change, index) => {
      // worker 只把这个前缀的键当新建 / 删除的批注（pdf.js `AnnotationEditorPrefix`）
      const key = `pdfjs_internal_editor_berth_ink_${index}`
      storage.setValue(key, change)
      return key
    })
    try {
      const bytes = await pdfDoc.saveDocument()
      const { length: keep } = await pdfDoc.getDownloadInfo()
      return { bytes, revision, keep }
    } finally {
      for (const key of keys) storage.remove(key)
    }
  }, [pdfDoc])

  const markSaved = useCallback((revision: number) => {
    if (revision > savedRevisionRef.current) {
      savedRevisionRef.current = revision
    }
  }, [])

  return {
    inking,
    setInking,
    mode,
    setMode,
    color,
    setColor,
    width,
    setWidth,
    canUndo: history.undo > 0,
    canRedo: history.redo > 0,
    changeRevision,
    undo,
    redo,
    attach,
    serialize,
    markSaved,
  }
}
