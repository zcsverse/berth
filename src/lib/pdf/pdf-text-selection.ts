/**
 * PDF 选字：鼠标位置交给引擎找字（pdf-text-engine.ts），这里只管拖动、画选区和复制。
 * 触屏仍用系统自己的长按选字；引擎打不开的文件也退回浏览器选字。
 */
import {
  readSurfaceSelection,
  registerSurfaceSelection,
  SURFACE_SELECTION_EVENT,
} from "@/pointer/capture"
import type { PdfHighlightRect } from "./pdf-highlight-store"
import { mergePdfSelectionRects } from "./pdf-selection-geometry"
import {
  joinPdfLines,
  openPdfText,
  type PdfPageText,
  type PdfTextSource,
} from "./pdf-text-engine"

export type PdfSelectionGeometry = {
  quote: string
  /** 1-based 页码 → 0–1 页面坐标的矩形 */
  pages: Map<number, PdfHighlightRect[]>
}

interface PdfViewerLike {
  container: HTMLElement
  eventBus: {
    on(name: string, listener: () => void): void
    off(name: string, listener: () => void): void
  }
}

/** 页内一段连续的字，两头都含。 */
type Span = { page: number; from: number; to: number }
type PagePoint = { page: number; x: number; y: number }

type Drag = {
  press: PagePoint
  clientX: number
  clientY: number
  /** 1 逐字，2 逐词，3 逐行 */
  unit: number
  anchor: Span | null
  moved: boolean
  released: boolean
}

const DRAG_THRESHOLD_PX = 3
const EDGE_SCROLL_PX = 24
/** 指针所在处没有字时，沿水平方向往起点找回这一行的行尾，分这么多步。 */
const LINE_PROBES = 60

/**
 * 指针处的字。停在行尾右边、行首左边的空白里时，取同一行最靠边的那个字；
 * 整行都没有字（段落之间）返回 null，选区停在原处。
 */
export function charNear(
  text: PdfPageText,
  x: number,
  y: number,
  towardX: number
): number | null {
  for (let step = 0; step <= LINE_PROBES; step++) {
    const index = text.charAt(x + ((towardX - x) * step) / LINE_PROBES, y)
    if (index !== null) return index
  }
  return null
}

/** 由起点、终点两段得到选中的范围，不管往哪个方向拖。 */
export function spanBetween(a: Span, b: Span): { start: Span; end: Span } {
  const aFirst = a.page < b.page || (a.page === b.page && a.from <= b.from)
  const [start, end] = aFirst ? [a, b] : [b, a]
  return start.page === end.page && start.to > end.to
    ? { start, end: start }
    : { start, end }
}

let active: { clear(): void } | null = null

export function attachPdfTextSelection(
  viewer: PdfViewerLike,
  source: PdfTextSource
) {
  const { container } = viewer
  const engineText = openPdfText(source)
  const abort = new AbortController()
  const { signal } = abort

  let range: { anchor: Span; focus: Span } | null = null
  let rects = new Map<number, PdfHighlightRect[]>()
  let text = ""
  let drag: Drag | null = null
  let failed = false
  let pressedByTouch = false
  let revision = 0
  let scrollFrame = 0

  const pageElement = (page: number) =>
    container.querySelector<HTMLElement>(`.page[data-page-number="${page}"]`)

  const notify = (committed: boolean) =>
    container.dispatchEvent(
      new CustomEvent(SURFACE_SELECTION_EVENT, {
        bubbles: true,
        detail: { committed },
      })
    )

  /** 还没读到的页先返回 undefined，读到后把当前拖动或选区重算一遍。 */
  const pageText = (page: number): PdfPageText | undefined => {
    const ready = engineText.loaded(page)
    if (ready) return ready
    engineText.page(page).then(
      () => {
        if (signal.aborted) return
        if (drag) updateDrag()
        else if (range) paintRange()
      },
      (error) => {
        if (signal.aborted || failed) return
        console.error("[pdf] text engine unavailable", error)
        failed = true
        drag = null
        clear()
      }
    )
    return undefined
  }

  const paint = () => {
    for (const layer of container.querySelectorAll(".berth-pdf-selection"))
      layer.remove()
    for (const [page, pageRects] of rects) {
      const element = pageElement(page)
      if (!element) continue
      const layer = document.createElement("div")
      layer.className = "berth-pdf-selection"
      for (const { x, y, w, h } of pageRects) {
        const block = layer.appendChild(document.createElement("div"))
        block.style.cssText = `left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%`
      }
      element.append(layer)
    }
  }

  /** 选区落在各页上的字；有页还没读到时返回 null。 */
  const slices = () => {
    if (!range) return null
    const { start, end } = spanBetween(range.anchor, range.focus)
    const result: { page: number; start: number; count: number }[] = []
    let complete = true
    for (let page = start.page; page <= end.page; page++) {
      const content = pageText(page)
      if (!content) {
        complete = false
        continue
      }
      const from = page === start.page ? start.from : 0
      const to = page === end.page ? end.to : content.charCount - 1
      if (to >= from) result.push({ page, start: from, count: to - from + 1 })
    }
    return { result, complete }
  }

  const paintRange = () => {
    const current = slices()
    if (!current) return
    rects = new Map(
      current.result.map(({ page, start, count }) => {
        const box = pageElement(page)?.getBoundingClientRect()
        return [
          page,
          mergePdfSelectionRects(
            engineText.loaded(page)?.rects({ start, count }) ?? [],
            box?.width ? box.height / box.width : undefined
          ),
        ]
      })
    )
    paint()
    if (current.complete && !drag) void commit(current.result)
  }

  const commit = async (
    parts: { page: number; start: number; count: number }[]
  ) => {
    const mine = ++revision
    try {
      const pages = await Promise.all(
        parts.map(({ page, start, count }) =>
          engineText.read(page, { start, count })
        )
      )
      if (mine !== revision || signal.aborted) return
      text = joinPdfLines(pages.join("\n")).trim()
      notify(true)
    } catch (error) {
      if (mine !== revision || signal.aborted) return
      console.error("[pdf] failed to read selected text", error)
      clear()
    }
  }

  const clear = () => {
    revision += 1
    const had = range !== null
    range = null
    rects = new Map()
    text = ""
    paint()
    if (had) notify(false)
  }

  const locate = (clientX: number, clientY: number): PagePoint | null => {
    let nearest: { page: number; box: DOMRect; distance: number } | null = null
    for (const element of container.querySelectorAll<HTMLElement>(
      ".page[data-page-number]"
    )) {
      const box = element.getBoundingClientRect()
      const distance = Math.max(box.top - clientY, clientY - box.bottom, 0)
      if (!nearest || distance < nearest.distance)
        nearest = { page: Number(element.dataset.pageNumber), box, distance }
      if (distance === 0) break
    }
    if (!nearest?.box.width || !nearest.box.height) return null
    const { page, box } = nearest
    return {
      page,
      x: (clientX - box.left) / box.width,
      y: (clientY - box.top) / box.height,
    }
  }

  const spanAt = (
    page: number,
    content: PdfPageText,
    index: number,
    unit: number
  ): Span => {
    const found =
      unit === 2
        ? content.wordAt(index)
        : unit === 3
          ? content.lineAt(index)
          : null
    return found
      ? { page, from: found.start, to: found.start + found.count - 1 }
      : { page, from: index, to: index }
  }

  const updateDrag = () => {
    const current = drag
    if (!current) return
    const { press, unit } = current
    if (!current.anchor) {
      const content = pageText(press.page)
      if (!content) return
      const index = content.charAt(press.x, press.y)
      // 按在空白处不起选
      if (index === null) {
        drag = null
        return
      }
      current.anchor = spanAt(press.page, content, index, unit)
    }
    if (current.moved || unit > 1) {
      const at = locate(current.clientX, current.clientY)
      const content = at && pageText(at.page)
      if (at && !content) return
      const index =
        at && content
          ? charNear(
              content,
              at.x,
              at.y,
              at.page === press.page ? press.x : 0.5
            )
          : null
      const focus =
        at && content && index !== null
          ? spanAt(at.page, content, index, unit)
          : (range?.focus ?? current.anchor)
      range = { anchor: current.anchor, focus }
    }
    if (current.released) drag = null
    paintRange()
  }

  const edgeScroll = () => {
    scrollFrame = 0
    if (!drag || drag.released || !drag.moved) return
    const box = container.getBoundingClientRect()
    const step = (before: number, after: number) =>
      before < EDGE_SCROLL_PX
        ? (before - EDGE_SCROLL_PX) / 2
        : after < EDGE_SCROLL_PX
          ? (EDGE_SCROLL_PX - after) / 2
          : 0
    const top = step(drag.clientY - box.top, box.bottom - drag.clientY)
    if (!top) return
    const before = container.scrollTop
    container.scrollTop += Math.max(-40, Math.min(40, top))
    if (container.scrollTop === before) return
    updateDrag()
    scrollFrame = requestAnimationFrame(edgeScroll)
  }

  const onMouseDown = (event: MouseEvent) => {
    const target = event.target as Element
    if (
      event.button !== 0 ||
      pressedByTouch ||
      failed ||
      container.classList.contains("berth-pdf-inking") ||
      !target.closest(".page") ||
      target.closest("input, textarea, select")
    )
      return
    const press = locate(event.clientX, event.clientY)
    if (!press) return
    // 浏览器自己的选字和拖链接都不要，焦点移到页面上好接住复制
    event.preventDefault()
    container.focus({ preventScroll: true })
    window.getSelection()?.removeAllRanges()
    if (active !== controller) active?.clear()
    active = controller
    const anchor = event.shiftKey ? (range?.anchor ?? null) : null
    if (!anchor) clear()
    drag = {
      press,
      clientX: event.clientX,
      clientY: event.clientY,
      unit: anchor ? 1 : Math.min(3, Math.max(1, event.detail)),
      anchor,
      moved: anchor !== null,
      released: false,
    }
    updateDrag()
  }

  const onMouseMove = (event: MouseEvent) => {
    if (!drag || drag.released) return
    if (
      !drag.moved &&
      Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) <
        DRAG_THRESHOLD_PX
    )
      return
    drag.moved = true
    drag.clientX = event.clientX
    drag.clientY = event.clientY
    updateDrag()
    if (!scrollFrame) scrollFrame = requestAnimationFrame(edgeScroll)
  }

  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0 || !drag || drag.released) return
    drag.released = true
    // 从链接或高亮上拖出选区后，松手不算点击它
    if (drag.moved) {
      const swallow = (click: MouseEvent) => {
        click.preventDefault()
        click.stopPropagation()
      }
      window.addEventListener("click", swallow, { capture: true, once: true })
      setTimeout(() => window.removeEventListener("click", swallow, true))
    }
    updateDrag()
  }

  const visible = () => container.checkVisibility?.() !== false

  const onCopy = (event: ClipboardEvent) => {
    const focused = document.activeElement
    if (
      !text ||
      !visible() ||
      active !== controller ||
      focused?.closest("input, textarea, [contenteditable=true]")
    )
      return
    event.clipboardData?.setData("text/plain", text)
    event.preventDefault()
  }

  const controller = { clear }

  container.tabIndex = -1
  container.addEventListener(
    "pointerdown",
    (event) => {
      pressedByTouch = event.pointerType === "touch"
    },
    { capture: true, signal }
  )
  // 指针移到页面上就先读这一页，按下时不用再等引擎启动；出错留给按下时处理
  container.addEventListener(
    "mouseover",
    (event) => {
      const page = Number(
        (event.target as Element).closest<HTMLElement>(".page")?.dataset
          .pageNumber
      )
      if (!page || pressedByTouch || failed || engineText.loaded(page)) return
      engineText.page(page).catch(() => undefined)
    },
    { signal }
  )
  container.addEventListener("mousedown", onMouseDown, { signal })
  container.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") clear()
    },
    { signal }
  )
  window.addEventListener("mousemove", onMouseMove, { signal })
  window.addEventListener("mouseup", onMouseUp, { signal })
  document.addEventListener("copy", onCopy, { signal })
  document.addEventListener(
    "selectionchange",
    () => {
      // 用户改在别处选字了
      if (range && window.getSelection()?.isCollapsed === false) clear()
    },
    { signal }
  )
  // pdf.js 重画页面时会清掉页内的东西
  viewer.eventBus.on("pagerendered", paint)

  const unregister = registerSurfaceSelection(container, () => {
    if (!text || !visible()) return null
    const [page] = rects.keys()
    const boxes = [
      ...container.querySelectorAll(".berth-pdf-selection > div"),
    ].map((block) => block.getBoundingClientRect())
    return {
      text,
      page,
      rect: {
        left: Math.min(...boxes.map((box) => box.left)),
        top: Math.min(...boxes.map((box) => box.top)),
        right: Math.max(...boxes.map((box) => box.right)),
        bottom: Math.max(...boxes.map((box) => box.bottom)),
      },
    }
  })

  return {
    getGeometry: (): PdfSelectionGeometry | null =>
      readSurfaceSelection(container)
        ? { quote: text, pages: new Map(rects) }
        : nativeSelectionGeometry(container),
    detach: () => {
      abort.abort()
      cancelAnimationFrame(scrollFrame)
      drag = null
      clear()
      unregister()
      viewer.eventBus.off("pagerendered", paint)
      if (active === controller) active = null
      void engineText.close()
    },
  }
}

/** 触屏长按选字用的是浏览器选区，高亮时换算成页面坐标。 */
export function nativeSelectionGeometry(
  container: HTMLElement
): PdfSelectionGeometry | null {
  const selection = window.getSelection()
  const quote = selection?.toString().trim()
  if (!selection?.rangeCount || !quote) return null
  const range = selection.getRangeAt(0)
  if (!container.contains(range.commonAncestorContainer)) return null
  const selected = [...range.getClientRects()]
  const pages = new Map<number, PdfHighlightRect[]>()
  for (const element of container.querySelectorAll<HTMLElement>(
    ".page[data-page-number]"
  )) {
    const box = element.getBoundingClientRect()
    const inside = selected
      .filter((rect) => {
        const middle = (rect.top + rect.bottom) / 2
        return middle >= box.top && middle <= box.bottom
      })
      .map((rect) => ({
        x: (rect.left - box.left) / box.width,
        y: (rect.top - box.top) / box.height,
        w: rect.width / box.width,
        h: rect.height / box.height,
      }))
    if (inside.length)
      pages.set(
        Number(element.dataset.pageNumber),
        mergePdfSelectionRects(inside, box.height / box.width)
      )
  }
  return pages.size ? { quote, pages } : null
}
