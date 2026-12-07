import type { PDFDocumentProxy } from "pdfjs-dist"
import {
  HIGHLIGHTER_OPACITY,
  inkStrokeHit,
  inkStrokePath,
} from "@/lib/pdf/pdf-ink"
import type { PdfDocumentSession } from "@/lib/pdf/open-pdf-document"
import {
  PAPER,
  paperPage,
  parseNote,
  serializeNote,
  type Note,
  type Page,
  type PaperStyle,
  type Stroke,
} from "@/lib/notebook/format"
import { icon, type IconName } from "@/lib/notebook/icons"
import { bounds, lassoSelect, moveStroke } from "@/lib/notebook/ink"

const SVG_NS = "http://www.w3.org/2000/svg"
const COLORS = ["#111827", "#2563eb", "#dc2626", "#16a34a", "#9333ea"]
const WIDTHS = [0.8, 1.5, 3]
const STYLES: readonly [PaperStyle, string][] = [
  ["lined", "paperLined"],
  ["grid", "paperGrid"],
  ["dot", "paperDot"],
  ["blank", "paperBlank"],
]
const HISTORY_LIMIT = 100
/** 橡皮半径（屏幕 CSS 像素） */
const ERASER_RADIUS = 10
/** 笔抬起后这么久内落下的触摸也当手掌 */
const PALM_GRACE_MS = 400
const STYLUS_SEEN_KEY = "berth.notes.stylusSeen"
const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
}

let nextInstanceId = 1

export interface NotebookHost {
  path: string
  readOnly: boolean
  initialContent: string
  onChange(content: string): void
  /** 打开项目里的 PDF（复用阅读器的 `openPdfDocument`，url / data / range 三种来源都由它处理） */
  openPdf(relPath: string): Promise<PdfDocumentSession>
  readBase64(relPath: string): Promise<string>
  listImportableFiles(): Promise<string[]>
  notify(message: string, level?: "info" | "error"): void
  transcribe(relPath: string): Promise<void>
  /** 界面文案（`Notebook` 命名空间） */
  t(key: string, values?: Record<string, string | number>): string
}

export interface NotebookController {
  applyExternalContent(next: string): void
  importFile(relPath: string): Promise<void>
  destroy(): void
}

const bytes = (base64: string) =>
  Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))

function drawPaper(ctx: CanvasRenderingContext2D, page: Page) {
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, page.w, page.h)
  if (page.bg.kind !== "paper" || page.bg.style === "blank") return
  ctx.strokeStyle = "#cbd5e1"
  ctx.fillStyle = "#94a3b8"
  ctx.lineWidth = 0.5
  const style = page.bg.style
  const step = style === "lined" ? 28 : 20
  for (let y = style === "lined" ? 84 : step; y < page.h; y += step) {
    if (style === "dot") {
      for (let x = step; x < page.w; x += step) {
        ctx.fillRect(x - 0.6, y - 0.6, 1.2, 1.2)
      }
      continue
    }
    ctx.beginPath()
    ctx.moveTo(style === "lined" ? 36 : 0, y)
    ctx.lineTo(style === "lined" ? page.w - 36 : page.w, y)
    ctx.stroke()
  }
  if (style === "grid") {
    for (let x = step; x < page.w; x += step) {
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, page.h)
      ctx.stroke()
    }
  }
}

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
    // 忽略存储不可用
  }
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

export function mountNotebook(
  container: HTMLElement,
  host: NotebookHost
): NotebookController {
  const moreId = `berth-nb-more-${nextInstanceId++}`
  const pdfDocs = new Map<string, Promise<PdfDocumentSession>>()
  const images = new Map<string, Promise<HTMLImageElement>>()
  const objectUrls: string[] = []
  let destroyed = false

  container.className = "berth-notebook"
  container.innerHTML = `
    <div class="nb-toolbar"></div>
    <div class="nb-scroller">
      <details class="nb-text" hidden>
        <summary>${host.t("text")}</summary>
        <pre></pre>
      </details>
      <div class="nb-pages"></div>
    </div>
    <dialog class="nb-import"></dialog>
  `

  const toolbar = container.querySelector(".nb-toolbar") as HTMLElement
  const scroller = container.querySelector(".nb-scroller") as HTMLElement
  const pagesEl = container.querySelector(".nb-pages") as HTMLElement
  const textEl = container.querySelector(".nb-text") as HTMLDetailsElement
  const dialog = container.querySelector(".nb-import") as HTMLDialogElement

  function pdfDoc(src: string): Promise<PDFDocumentProxy> {
    let session = pdfDocs.get(src)
    if (!session) {
      session = host.openPdf(src)
      session.catch(() => pdfDocs.delete(src))
      pdfDocs.set(src, session)
    }
    return session.then((opened) => opened.document)
  }

  function image(src: string): Promise<HTMLImageElement> {
    let img = images.get(src)
    if (!img) {
      img = host.readBase64(src).then((data) => {
        const ext = src.split(".").pop()?.toLowerCase() ?? ""
        const el = new Image()
        const url = URL.createObjectURL(
          new Blob([bytes(data)], { type: IMAGE_MIME[ext] ?? "image/png" })
        )
        objectUrls.push(url)
        el.src = url
        return el.decode().then(() => el)
      })
      img.catch(() => images.delete(src))
      images.set(src, img)
    }
    return img
  }

  async function paintBackground(
    canvas: HTMLCanvasElement,
    page: Page,
    scalePx: number
  ) {
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    ctx.setTransform(scalePx, 0, 0, scalePx, 0, 0)
    drawPaper(ctx, page)
    if (page.bg.kind === "image") {
      ctx.drawImage(await image(page.bg.src), 0, 0, page.w, page.h)
    } else if (page.bg.kind === "pdf") {
      const pdfPage = await (await pdfDoc(page.bg.src)).getPage(page.bg.page)
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      await pdfPage.render({
        canvas,
        canvasContext: ctx,
        viewport: pdfPage.getViewport({
          scale: (scalePx * page.w) / pdfPage.getViewport({ scale: 1 }).width,
        }),
      }).promise
    }
  }

  const model: {
    note: Note
    tool: "pen" | "highlighter" | "eraser" | "lasso"
    color: string
    width: number
    paper: PaperStyle
    zoom: number
    undo: Page[][]
    redo: Page[][]
    selection: { page: number; strokes: Stroke[] } | null
    stylusSeen: boolean
    readOnly: boolean
  } = {
    note: parseNote(host.initialContent),
    tool: "pen",
    color: COLORS[0],
    width: WIDTHS[0],
    paper: "lined",
    zoom: 1,
    undo: [],
    redo: [],
    selection: null,
    stylusSeen: readStylusSeen(),
    readOnly: host.readOnly,
  }

  type PageView = {
    el: HTMLElement
    canvas: HTMLCanvasElement
    svg: SVGSVGElement
    ink: SVGGElement
    overlay: SVGGElement
    painted: number
  }

  let views: PageView[] = []
  const paths = new WeakMap<Stroke, string>()

  const save = () => host.onChange(serializeNote(model.note))

  const snapshot = () =>
    model.note.pages.map((p) => ({ ...p, strokes: [...p.strokes] }))

  const commit = (before: Page[]) => {
    model.undo.push(before)
    if (model.undo.length > HISTORY_LIMIT) model.undo.shift()
    model.redo = []
    save()
    renderToolbar()
  }

  const step = (which: "undo" | "redo") => {
    const from = which === "undo" ? model.undo : model.redo
    const to = which === "undo" ? model.redo : model.undo
    const pages = from.pop()
    if (!pages) return
    to.push(snapshot())
    const structural = pages.length !== model.note.pages.length
    model.note.pages = pages
    model.selection = null
    if (structural) renderPages()
    else views.forEach((_, i) => renderInk(i))
    save()
    renderToolbar()
  }

  const fitScale = () =>
    Math.min(Math.max((scroller.clientWidth - 32) / PAPER.w, 0.25), 1.6)
  const scale = () => fitScale() * model.zoom

  const strokeEl = (stroke: Stroke) => {
    let d = paths.get(stroke)
    if (d === undefined) {
      d = inkStrokePath(stroke)
      paths.set(stroke, d)
    }
    const path = document.createElementNS(SVG_NS, "path")
    path.setAttribute("d", d)
    path.setAttribute("fill", stroke.color)
    if (stroke.tool === "highlighter") {
      path.setAttribute("fill-opacity", String(HIGHLIGHTER_OPACITY))
    }
    return path
  }

  function renderInk(i: number) {
    const view = views[i]
    if (!view) return
    view.ink.replaceChildren(...model.note.pages[i].strokes.map(strokeEl))
    view.overlay.replaceChildren()
    const sel = model.selection
    if (sel?.page === i && sel.strokes.length) {
      const box = bounds(sel.strokes)
      const rect = document.createElementNS(SVG_NS, "rect")
      for (const [k, v] of Object.entries({
        x: box.x - 4,
        y: box.y - 4,
        width: box.w + 8,
        height: box.h + 8,
      })) {
        rect.setAttribute(k, String(v))
      }
      rect.setAttribute("class", "selection")
      view.overlay.append(rect)
    }
  }

  function sizePage(p: {
    el: HTMLElement
    canvas: HTMLCanvasElement
    page: Page
    s: number
  }) {
    p.el.style.width = `${p.page.w * p.s}px`
    p.el.style.setProperty("--h", `${p.page.h * p.s}px`)
    p.canvas.style.width = `${p.page.w * p.s}px`
    p.canvas.style.height = `${p.page.h * p.s}px`
  }

  const visible = new Set<number>()
  const visibility = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const i = Number((entry.target as HTMLElement).dataset.index)
        if (entry.isIntersecting) {
          visible.add(i)
          void paint(i)
        } else {
          visible.delete(i)
        }
      }
    },
    { root: scroller, rootMargin: "600px 0px" }
  )

  async function paint(i: number) {
    if (destroyed) return
    const view = views[i]
    const page = model.note.pages[i]
    const px = scale() * devicePixelRatio
    if (!view || !page || view.painted === px) return
    view.painted = px
    view.canvas.width = Math.ceil(page.w * px)
    view.canvas.height = Math.ceil(page.h * px)
    await paintBackground(view.canvas, page, px).catch((error) => {
      view.painted = 0
      if (!destroyed)
        host.notify(
          host.t("backgroundFailed", { error: String(error) }),
          "error"
        )
    })
  }

  function renderPages() {
    visibility.disconnect()
    visible.clear()
    const s = scale()
    views = model.note.pages.map((page, i) => {
      const el = document.createElement("section")
      el.className = "page"
      el.dataset.index = String(i)
      const canvas = document.createElement("canvas")
      const svg = document.createElementNS(SVG_NS, "svg")
      svg.setAttribute("viewBox", `0 0 ${page.w} ${page.h}`)
      const ink = document.createElementNS(SVG_NS, "g")
      const overlay = document.createElementNS(SVG_NS, "g")
      svg.append(ink, overlay)
      const footer = document.createElement("footer")
      footer.innerHTML = `<span>${i + 1} / ${model.note.pages.length}</span>
        <button data-act="add-after" data-index="${i}">${host.t("addPageAfter")}</button>
        <button data-act="delete-page" data-index="${i}" ${model.note.pages.length < 2 ? "disabled" : ""}>${host.t("deletePage")}</button>`
      el.append(canvas, svg, footer)
      sizePage({ el, canvas, page, s })
      return { el, canvas, svg, ink, overlay, painted: 0 }
    })
    pagesEl.replaceChildren(...views.map((v) => v.el))
    views.forEach((v, i) => {
      renderInk(i)
      visibility.observe(v.el)
    })
  }

  let repaintTimer = 0
  function setZoom(
    zoom: number,
    cx = scroller.clientWidth / 2,
    cy = scroller.clientHeight / 2
  ) {
    const next = Math.min(4, Math.max(0.5, zoom))
    const ratio = next / model.zoom
    if (ratio === 1) return
    const left = (scroller.scrollLeft + cx) * ratio - cx
    const top = (scroller.scrollTop + cy) * ratio - cy
    model.zoom = next
    const s = scale()
    views.forEach((v, i) =>
      sizePage({ el: v.el, canvas: v.canvas, page: model.note.pages[i], s })
    )
    scroller.scrollLeft = left
    scroller.scrollTop = top
    window.clearTimeout(repaintTimer)
    repaintTimer = window.setTimeout(
      () => visible.forEach((i) => void paint(i)),
      200
    )
  }

  function renderText() {
    const pre = textEl.querySelector("pre")
    if (pre) pre.textContent = model.note.text
    textEl.hidden = !model.note.text
  }

  function renderToolbar() {
    const btn = (act: string, name: IconName, label: string, extra = "") =>
      `<button data-act="${act}" class="icon-btn" title="${label}" aria-label="${label}" ${extra}>${icon(name)}</button>`
    const tools = (
      [
        ["pen", "pen", host.t("pen")],
        ["highlighter", "highlighter", host.t("highlighter")],
        ["eraser", "eraser", host.t("eraser")],
        ["lasso", "lasso", host.t("lasso")],
      ] as const
    )
      .map(([id, name, label]) =>
        btn(
          "tool",
          name,
          label,
          `data-value="${id}" ${model.tool === id ? 'aria-pressed="true"' : ""}`
        )
      )
      .join("")
    const colors = COLORS.map(
      (c) =>
        `<button data-act="color" data-value="${c}" class="swatch ${model.color === c ? "on" : ""}" style="--c:${c}" aria-label="${c}"></button>`
    ).join("")
    const widths = WIDTHS.map(
      (w) =>
        `<button data-act="width" data-value="${w}" class="width ${model.width === w ? "on" : ""}" aria-label="${host.t("width", { width: w })}"><i style="--w:${w * 2 + 2}px"></i></button>`
    ).join("")
    const styles = STYLES.map(
      ([id, label]) =>
        `<option value="${id}" ${model.paper === id ? "selected" : ""}>${host.t(label)}</option>`
    ).join("")
    toolbar.innerHTML = model.readOnly
      ? `<span class="muted">${host.t("readOnly")}</span>`
      : `<div class="group">
          ${btn("undo", "undo", host.t("undo"), model.undo.length ? "" : "disabled")}
          ${btn("redo", "redo", host.t("redo"), model.redo.length ? "" : "disabled")}
        </div>
        <div class="group">${tools}</div>
        <div class="group">${colors}</div>
        <div class="group">${widths}</div>
        ${model.selection?.strokes.length ? `<div class="group">${btn("delete-selection", "trash", host.t("deleteSelection"))}</div>` : ""}
        <div class="group end">
          ${btn("add-page", "addPage", host.t("addPage"))}
          ${btn("more", "more", host.t("more"), `popovertarget="${moreId}"`)}
        </div>
        <div id="${moreId}" class="nb-more" popover>
          <label>${host.t("newPagePaper")} <select data-act="paper">${styles}</select></label>
          <div class="row">
            ${btn("zoom", "zoomOut", host.t("zoomOut"), 'data-value="-1"')}
            ${btn("zoom", "fitWidth", host.t("fitWidth"), 'data-value="0"')}
            ${btn("zoom", "zoomIn", host.t("zoomIn"), 'data-value="1"')}
          </div>
          <button data-act="import" class="menu-item">${icon("import")}${host.t("import")}</button>
          <button data-act="transcribe" class="menu-item">${icon("transcribe")}${host.t("transcribe")}</button>
        </div>`
  }

  function insertPages(at: number, pages: Page[]) {
    const before = snapshot()
    const list = model.note.pages
    if (
      list.length === 1 &&
      !list[0].strokes.length &&
      list[0].bg.kind === "paper" &&
      pages.some((p) => p.bg.kind !== "paper")
    ) {
      list.splice(0, 1, ...pages)
    } else {
      list.splice(at, 0, ...pages)
    }
    model.selection = null
    renderPages()
    commit(before)
    views[Math.min(at, views.length - 1)]?.el.scrollIntoView({ block: "start" })
  }

  function deletePage(i: number) {
    if (model.note.pages.length < 2) return
    const before = snapshot()
    model.note.pages.splice(i, 1)
    model.selection = null
    renderPages()
    commit(before)
  }

  const isOnScreen = (i: number) => {
    const r = views[i]?.el.getBoundingClientRect()
    return !!r && r.bottom > 0 && r.top < window.innerHeight
  }
  const currentPage = () => {
    const onScreen = [...visible].filter((i) => isOnScreen(i))
    return onScreen.length ? Math.min(...onScreen) : 0
  }

  async function importFile(path: string) {
    const ext = path.split(".").pop()?.toLowerCase() ?? ""
    try {
      let pages: Page[]
      if (ext === "pdf") {
        const doc = await pdfDoc(path)
        pages = []
        for (let n = 1; n <= doc.numPages; n++) {
          const { width, height } = (await doc.getPage(n)).getViewport({
            scale: 1,
          })
          pages.push({
            w: width,
            h: height,
            bg: { kind: "pdf", src: path, page: n },
            strokes: [],
          })
        }
      } else if (IMAGE_MIME[ext]) {
        const img = await image(path)
        pages = [
          {
            w: PAPER.w,
            h: (PAPER.w * img.naturalHeight) / img.naturalWidth,
            bg: { kind: "image", src: path },
            strokes: [],
          },
        ]
      } else {
        host.notify(host.t("importUnsupported"), "error")
        return
      }
      insertPages(currentPage() + 1, pages)
    } catch (error) {
      host.notify(host.t("importFailed", { error: String(error) }), "error")
    }
  }

  async function openImport() {
    dialog.innerHTML = `<p class="muted">${host.t("loadingFiles")}</p>`
    dialog.showModal()
    try {
      const files = await host.listImportableFiles()
      const rows = files
        .map(
          (f) =>
            `<button class="file-row" data-act="import-file" data-value="${esc(f)}">${esc(f)}</button>`
        )
        .join("")
      dialog.innerHTML = `<header><input type="search" placeholder="${host.t("filterFiles")}" data-act="filter"><button data-act="close">${host.t("close")}</button></header>
        <div class="files">${rows}</div>`
    } catch (error) {
      dialog.innerHTML = `<p class="error">${esc(String(error))}</p><button data-act="close">${host.t("close")}</button>`
    }
  }

  function transcribe() {
    void host
      .transcribe(host.path)
      .catch((error) =>
        host.notify(
          host.t("transcribeFailed", { error: String(error) }),
          "error"
        )
      )
  }

  type Draw = {
    id: number
    touch: boolean
    page: number
    before: Page[]
    kind: "ink" | "erase" | "lasso" | "move"
    stroke?: Stroke
    erased?: Stroke[]
    live?: SVGPathElement
    lasso?: number[]
    from?: [number, number]
    moved?: Stroke[]
    frame: number
  }

  let draw: Draw | null = null
  let pan: {
    id: number
    x: number
    y: number
    top: number
    left: number
  } | null = null
  const touches = new Map<number, { x: number; y: number }>()
  let pinch: { dist: number; zoom: number } | null = null
  const palms = new Set<number>()
  let penUpAt = 0

  const toPage = (i: number, e: PointerEvent): [number, number] => {
    const rect = views[i].svg.getBoundingClientRect()
    const page = model.note.pages[i]
    return [
      ((e.clientX - rect.left) * page.w) / rect.width,
      ((e.clientY - rect.top) * page.h) / rect.height,
    ]
  }

  function cancelDraw() {
    if (!draw) return
    cancelAnimationFrame(draw.frame)
    model.note.pages = draw.before
    renderInk(draw.page)
    palms.add(draw.id)
    draw = null
  }

  function extend(e: PointerEvent) {
    if (!draw) return
    const samples = e.getCoalescedEvents?.() ?? []
    const page = model.note.pages[draw.page]
    for (const sample of samples.length ? samples : [e]) {
      const [x, y] = toPage(draw.page, sample)
      if (draw.kind === "ink" && draw.stroke) {
        draw.stroke.points.push(
          x,
          y,
          sample.pointerType === "pen" && sample.pressure > 0
            ? sample.pressure
            : 0.5
        )
      } else if (draw.kind === "erase") {
        const radius = ERASER_RADIUS / scale()
        const hit = page.strokes.filter((s) => inkStrokeHit(s, x, y, radius))
        if (hit.length) {
          page.strokes = page.strokes.filter((s) => !hit.includes(s))
          draw.erased?.push(...hit)
          renderInk(draw.page)
        }
      } else if (draw.kind === "lasso") {
        draw.lasso?.push(x, y)
      } else if (draw.kind === "move" && draw.from && model.selection) {
        const [dx, dy] = [x - draw.from[0], y - draw.from[1]]
        const moved = model.selection.strokes.map((s) => moveStroke(s, dx, dy))
        const original = new Set(model.selection.strokes)
        page.strokes = [
          ...draw.before[draw.page].strokes.filter((s) => !original.has(s)),
          ...moved,
        ]
        draw.moved = moved
      }
    }
    if (draw.frame) return
    const current = draw
    current.frame = requestAnimationFrame(() => {
      current.frame = 0
      if (current.kind === "ink" && current.stroke && current.live) {
        current.live.setAttribute("d", inkStrokePath(current.stroke))
      } else if (current.kind === "lasso" && current.lasso) {
        const pts = current.lasso
        let d = ""
        for (let i = 0; i < pts.length; i += 2) {
          d += `${i ? "L" : "M"}${pts[i]} ${pts[i + 1]}`
        }
        current.live?.setAttribute("d", `${d}Z`)
      } else if (current.kind === "move") {
        renderInk(current.page)
      }
    })
  }

  function finish() {
    if (!draw) return
    const done = draw
    draw = null
    cancelAnimationFrame(done.frame)
    const page = model.note.pages[done.page]
    if (done.kind === "ink" && done.stroke) {
      done.live?.remove()
      paths.delete(done.stroke)
      if (done.stroke.points.length) {
        page.strokes = [...page.strokes, done.stroke]
        commit(done.before)
      }
      renderInk(done.page)
    } else if (done.kind === "erase" && done.erased?.length) {
      commit(done.before)
    } else if (done.kind === "lasso") {
      done.live?.remove()
      const strokes = lassoSelect(page.strokes, done.lasso ?? [])
      model.selection = strokes.length ? { page: done.page, strokes } : null
      renderInk(done.page)
      renderToolbar()
    } else if (done.kind === "move" && done.moved) {
      model.selection = { page: done.page, strokes: done.moved }
      renderInk(done.page)
      commit(done.before)
    }
  }

  function onDown(e: PointerEvent) {
    if (model.readOnly) return
    if (e.pointerType === "pen") {
      if (!model.stylusSeen) rememberStylusSeen()
      model.stylusSeen = true
      if (draw?.touch) cancelDraw()
      if (pan) {
        scroller.scrollTop = pan.top
        scroller.scrollLeft = pan.left
        palms.add(pan.id)
        pan = null
      }
    } else if (e.pointerType === "touch") {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (touches.size === 2 && !(draw && !draw.touch)) {
        if (draw?.touch) cancelDraw()
        pan = null
        const [a, b] = [...touches.values()]
        pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: model.zoom }
        e.preventDefault()
        return
      }
      if (model.stylusSeen || touches.size > 2) {
        e.preventDefault()
        if (draw || pinch || performance.now() - penUpAt < PALM_GRACE_MS) {
          palms.add(e.pointerId)
          return
        }
        pan = {
          id: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          top: scroller.scrollTop,
          left: scroller.scrollLeft,
        }
        return
      }
    }
    if (draw || (e.pointerType === "mouse" && e.button !== 0)) return
    const target = e.target as Element | null
    const pageEl = target?.closest?.(".page") as HTMLElement | null
    if (!pageEl || target?.closest("footer")) return
    const i = Number(pageEl.dataset.index)
    e.preventDefault()
    const before = snapshot()
    const touch = e.pointerType === "touch"
    if (model.tool === "lasso") {
      const [x, y] = toPage(i, e)
      const sel = model.selection
      const box = sel?.page === i ? bounds(sel.strokes) : null
      if (
        box &&
        x >= box.x - 8 &&
        x <= box.x + box.w + 8 &&
        y >= box.y - 8 &&
        y <= box.y + box.h + 8
      ) {
        draw = {
          id: e.pointerId,
          touch,
          page: i,
          before,
          kind: "move",
          from: [x, y],
          frame: 0,
        }
        return
      }
      if (sel) {
        model.selection = null
        renderInk(sel.page)
        renderToolbar()
      }
      const live = document.createElementNS(SVG_NS, "path")
      live.setAttribute("class", "lasso")
      views[i].overlay.append(live)
      draw = {
        id: e.pointerId,
        touch,
        page: i,
        before,
        kind: "lasso",
        lasso: [],
        live,
        frame: 0,
      }
    } else if (model.tool === "eraser") {
      draw = {
        id: e.pointerId,
        touch,
        page: i,
        before,
        kind: "erase",
        erased: [],
        frame: 0,
      }
    } else {
      const highlighter = model.tool === "highlighter"
      const stroke: Stroke = {
        tool: highlighter ? "highlighter" : "pen",
        color: highlighter ? "#facc15" : model.color,
        width: highlighter ? model.width * 8 : model.width,
        points: [],
      }
      const live = strokeEl(stroke)
      views[i].ink.append(live)
      draw = {
        id: e.pointerId,
        touch,
        page: i,
        before,
        kind: "ink",
        stroke,
        live,
        frame: 0,
      }
    }
    extend(e)
  }

  function onMove(e: PointerEvent) {
    if (e.pointerType === "touch" && touches.has(e.pointerId)) {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY })
    }
    if (pinch && touches.size >= 2) {
      e.preventDefault()
      const [a, b] = [...touches.values()]
      const rect = scroller.getBoundingClientRect()
      setZoom(
        (pinch.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.dist,
        (a.x + b.x) / 2 - rect.left,
        (a.y + b.y) / 2 - rect.top
      )
      return
    }
    if (pan && e.pointerId === pan.id) {
      e.preventDefault()
      scroller.scrollTop = pan.top - (e.clientY - pan.y)
      scroller.scrollLeft = pan.left - (e.clientX - pan.x)
      return
    }
    if (draw && e.pointerId === draw.id) {
      e.preventDefault()
      extend(e)
    }
  }

  function onUp(e: PointerEvent) {
    touches.delete(e.pointerId)
    if (touches.size < 2) pinch = null
    palms.delete(e.pointerId)
    if (pan && e.pointerId === pan.id) pan = null
    if (draw && e.pointerId === draw.id) {
      if (e.pointerType === "pen") penUpAt = performance.now()
      if (e.type === "pointercancel" && draw.touch) cancelDraw()
      else finish()
    }
  }

  function deleteSelection() {
    const sel = model.selection
    if (!sel) return
    const before = snapshot()
    const gone = new Set(sel.strokes)
    const page = model.note.pages[sel.page]
    page.strokes = page.strokes.filter((s) => !gone.has(s))
    model.selection = null
    renderInk(sel.page)
    commit(before)
  }

  const onTouchGuard = (e: Event) => {
    if (!(e.target as Element | null)?.closest?.("footer")) {
      e.preventDefault()
    }
  }

  const onWheel = (e: WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    const rect = scroller.getBoundingClientRect()
    setZoom(
      model.zoom * Math.exp(-e.deltaY / 300),
      e.clientX - rect.left,
      e.clientY - rect.top
    )
  }

  const onKeyDown = (e: KeyboardEvent) => {
    // 只在本容器可见时响应快捷键
    if (container.offsetParent === null) return
    if (
      (e.target as Element | null)?.closest?.("input, select, dialog, textarea")
    ) {
      return
    }
    const mod = e.ctrlKey || e.metaKey
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault()
      step(e.shiftKey ? "redo" : "undo")
    } else if (mod && e.key.toLowerCase() === "y") {
      e.preventDefault()
      step("redo")
    } else if (
      (e.key === "Delete" || e.key === "Backspace") &&
      model.selection
    ) {
      e.preventDefault()
      deleteSelection()
    }
  }

  const onClick = (e: MouseEvent) => {
    const el = (e.target as Element | null)?.closest?.(
      "[data-act]"
    ) as HTMLElement | null
    if (!el) return
    const { act, value, index } = el.dataset
    const moreEl = container.querySelector(`#${moreId}`) as
      | (HTMLElement & { hidePopover?: () => void })
      | null
    if (el.closest(`#${moreId}`) && el.tagName === "BUTTON" && act !== "zoom") {
      moreEl?.hidePopover?.()
    }
    if (act === "tool") {
      model.tool = value as typeof model.tool
      if (model.tool !== "lasso" && model.selection) {
        const page = model.selection.page
        model.selection = null
        renderInk(page)
      }
      renderToolbar()
    } else if (act === "color") {
      model.color = String(value)
      if (model.tool !== "highlighter") model.tool = "pen"
      renderToolbar()
    } else if (act === "width") {
      model.width = Number(value)
      renderToolbar()
    } else if (act === "undo" || act === "redo") {
      step(act)
    } else if (act === "delete-selection") {
      deleteSelection()
    } else if (act === "add-page") {
      insertPages(currentPage() + 1, [paperPage(model.paper)])
    } else if (act === "add-after") {
      insertPages(Number(index) + 1, [paperPage(model.paper)])
    } else if (act === "delete-page") {
      deletePage(Number(index))
    } else if (act === "import") {
      void openImport()
    } else if (act === "import-file") {
      dialog.close()
      void importFile(String(value))
    } else if (act === "close") {
      dialog.close()
    } else if (act === "transcribe") {
      transcribe()
    } else if (act === "zoom") {
      setZoom(
        Number(value) === 0 ? 1 : model.zoom * (Number(value) > 0 ? 1.25 : 0.8)
      )
    }
  }

  const onChangeInput = (e: Event) => {
    const el = e.target as HTMLSelectElement
    if (el.dataset.act === "paper") {
      model.paper = el.value as PaperStyle
    }
  }

  const onFilterInput = (e: Event) => {
    const el = e.target as HTMLInputElement
    if (el.dataset.act !== "filter") return
    const q = el.value.toLowerCase()
    for (const row of dialog.querySelectorAll<HTMLElement>(".file-row")) {
      row.hidden = !row.textContent?.toLowerCase().includes(q)
    }
  }

  pagesEl.addEventListener("pointerdown", onDown)
  for (const type of ["touchstart", "touchmove", "touchend"]) {
    pagesEl.addEventListener(type, onTouchGuard, { passive: false })
  }
  window.addEventListener("pointermove", onMove, { passive: false })
  window.addEventListener("pointerup", onUp)
  window.addEventListener("pointercancel", onUp)
  scroller.addEventListener("wheel", onWheel, { passive: false })
  window.addEventListener("keydown", onKeyDown)
  container.addEventListener("click", onClick)
  container.addEventListener("change", onChangeInput)
  container.addEventListener("input", onFilterInput)

  const resizeObserver = new ResizeObserver(() => {
    const s = scale()
    views.forEach((v, i) =>
      sizePage({ el: v.el, canvas: v.canvas, page: model.note.pages[i], s })
    )
    window.clearTimeout(repaintTimer)
    repaintTimer = window.setTimeout(
      () => visible.forEach((i) => void paint(i)),
      200
    )
  })
  resizeObserver.observe(scroller)

  renderToolbar()
  renderText()
  renderPages()

  return {
    // 外部改动（Agent 写文字区、别处同步）：笔迹变了就整体采用外部版本，本地已自动保存，
    // 撤销栈对应的是旧笔迹，一并清掉；只有文字变了就只换文字。都不回写文件，免得盖掉外部改动。
    applyExternalContent(next: string) {
      const incoming = parseNote(next)
      const ink = (pages: Note["pages"]) => serializeNote({ text: "", pages })
      if (ink(incoming.pages) !== ink(model.note.pages)) {
        model.note = incoming
        model.undo = []
        model.redo = []
        model.selection = null
        renderToolbar()
        renderPages()
        renderText()
        return
      }
      model.note.text = incoming.text
      renderText()
    },
    importFile,
    destroy() {
      destroyed = true
      window.clearTimeout(repaintTimer)
      if (draw) cancelAnimationFrame(draw.frame)
      visibility.disconnect()
      resizeObserver.disconnect()
      pagesEl.removeEventListener("pointerdown", onDown)
      for (const type of ["touchstart", "touchmove", "touchend"]) {
        pagesEl.removeEventListener(type, onTouchGuard)
      }
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      window.removeEventListener("pointercancel", onUp)
      scroller.removeEventListener("wheel", onWheel)
      window.removeEventListener("keydown", onKeyDown)
      container.removeEventListener("click", onClick)
      container.removeEventListener("change", onChangeInput)
      container.removeEventListener("input", onFilterInput)
      for (const url of objectUrls) URL.revokeObjectURL(url)
      for (const session of pdfDocs.values()) {
        void session.then((opened) => opened.close()).catch(() => undefined)
      }
      pdfDocs.clear()
      images.clear()
      container.innerHTML = ""
    },
  }
}
