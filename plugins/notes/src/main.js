// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 手写笔记本（`.note.md` 编辑器）：一页页的纸，Pencil 写字，手指拖动 / 双指缩放，手掌不理。
// 页面底可以是纸张模板、导入的 PDF 页或图片。读写、自动保存归宿主（docs/plugin-architecture.md §4.2）；
// embed 模式把整本渲染成 PNG，给 Agent 看手写内容（private/render.js）。
import "./style.css"
import {
  HIGHLIGHTER_OPACITY,
  inkStrokeHit,
  inkStrokePath,
} from "../../../src/lib/pdf/pdf-ink"
import { PAPER, paperPage, parseNote, serializeNote } from "./format.js"
import { icon } from "./icons.js"
import { bounds, lassoSelect, moveStroke } from "./ink.js"

/** @typedef {import("./format.js").Note} Note */
/** @typedef {import("./format.js").Page} Page */
/** @typedef {import("./format.js").Stroke} Stroke */

// pdf.js 只在有 PDF 底图时才加载：主包少四百多 KB，远程慢线路上打开普通笔记不等它
const loadPdfjs = () =>
  Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default
    return pdfjs
  })
const PDF_OPTIONS = {
  cMapUrl: new URL("pdfjs/cmaps/", location.href).href,
  cMapPacked: true,
  standardFontDataUrl: new URL("pdfjs/standard_fonts/", location.href).href,
}

const SVG_NS = "http://www.w3.org/2000/svg"
const COLORS = ["#111827", "#2563eb", "#dc2626", "#16a34a", "#9333ea"]
const WIDTHS = [0.8, 1.5, 3]
const STYLES = /** @type {const} */ ([
  ["lined", "横线"],
  ["grid", "方格"],
  ["dot", "点阵"],
  ["blank", "空白"],
])
const HISTORY_LIMIT = 100
/** 橡皮半径（屏幕 CSS 像素） */
const ERASER_RADIUS = 10
/** 笔抬起后这么久内落下的触摸也当手掌 */
const PALM_GRACE_MS = 400
const STYLUS_SEEN_KEY = "berth.notes.stylusSeen"
const PAGE_GAP = 16
const RENDER_SCALE = 1.5
const RENDER_MAX_PAGES = 30
const IMAGE_MIME = /** @type {Record<string, string>} */ ({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
})

// ─── 底图资源（按路径缓存；路径相对 files.* 的根） ───

/** @type {Map<string, Promise<import("pdfjs-dist").PDFDocumentProxy>>} */
const pdfDocs = new Map()
/** @type {Map<string, Promise<HTMLImageElement>>} */
const images = new Map()

/** @param {string} base64 */
const bytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))

/** @param {string} src */
function pdfDoc(src) {
  let doc = pdfDocs.get(src)
  if (!doc) {
    doc = Promise.all([berth.files.openPdf(src), loadPdfjs()]).then(
      ([file, pdfjs]) => {
        // 按范围读：只取画到的页，远程慢线路上不等整份 PDF
        const range = new pdfjs.PDFDataRangeTransport(file.length, null)
        /** @type {(error: unknown) => void} */
        let fail = () => {}
        const failed = new Promise((_, reject) => (fail = reject))
        range.requestDataRange = (begin, end) => {
          file.read(begin, end).then(
            (chunk) => range.onDataRange(begin, chunk),
            (error) => {
              fail(error)
              void task.destroy()
            }
          )
        }
        const task = pdfjs.getDocument({
          range,
          length: file.length,
          disableStream: true,
          disableAutoFetch: true,
          rangeChunkSize: 64 * 1024,
          ...PDF_OPTIONS,
        })
        return Promise.race([task.promise, failed])
      }
    )
    doc.catch(() => pdfDocs.delete(src))
    pdfDocs.set(src, doc)
  }
  return doc
}

/** @param {string} src */
function image(src) {
  let img = images.get(src)
  if (!img) {
    img = berth.files.readBase64(src).then((data) => {
      const ext = src.split(".").pop()?.toLowerCase() ?? ""
      const el = new Image()
      el.src = URL.createObjectURL(
        new Blob([bytes(data)], { type: IMAGE_MIME[ext] ?? "image/png" })
      )
      return el.decode().then(() => el)
    })
    img.catch(() => images.delete(src))
    images.set(src, img)
  }
  return img
}

/**
 * 纸张模板画进 2D 上下文（页面坐标）。
 * @param {CanvasRenderingContext2D} ctx
 * @param {Page} page
 */
function drawPaper(ctx, page) {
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
      for (let x = step; x < page.w; x += step)
        ctx.fillRect(x - 0.6, y - 0.6, 1.2, 1.2)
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

/**
 * 整页底图画进画布：canvas 尺寸已按 scale 定好。
 * @param {HTMLCanvasElement} canvas
 * @param {Page} page
 * @param {number} scale 页面单位 → 画布像素
 */
async function paintBackground(canvas, page, scale) {
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"))
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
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
        scale: (scale * page.w) / pdfPage.getViewport({ scale: 1 }).width,
      }),
    }).promise
  }
}

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {Stroke[]} strokes
 */
function drawStrokes(ctx, strokes) {
  for (const stroke of strokes) {
    ctx.globalAlpha = stroke.tool === "highlighter" ? HIGHLIGHTER_OPACITY : 1
    ctx.fillStyle = stroke.color
    ctx.fill(new Path2D(inkStrokePath(stroke)))
  }
  ctx.globalAlpha = 1
}

// ─── embed：整本渲染成一张 PNG ───

/** @param {string} content */
async function renderNote(content) {
  const pages = parseNote(content).pages.slice(0, RENDER_MAX_PAGES)
  const width = Math.max(...pages.map((p) => p.w)) * RENDER_SCALE
  const height =
    pages.reduce((sum, p) => sum + p.h * RENDER_SCALE + PAGE_GAP, 0) - PAGE_GAP
  const out = document.createElement("canvas")
  out.width = Math.ceil(width)
  out.height = Math.ceil(height)
  const ctx = /** @type {CanvasRenderingContext2D} */ (out.getContext("2d"))
  ctx.fillStyle = "#e5e7eb"
  ctx.fillRect(0, 0, out.width, out.height)
  let top = 0
  for (const page of pages) {
    const canvas = document.createElement("canvas")
    canvas.width = Math.ceil(page.w * RENDER_SCALE)
    canvas.height = Math.ceil(page.h * RENDER_SCALE)
    await paintBackground(canvas, page, RENDER_SCALE).catch(() => undefined)
    const pageCtx = /** @type {CanvasRenderingContext2D} */ (
      canvas.getContext("2d")
    )
    pageCtx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0)
    drawStrokes(pageCtx, page.strokes)
    ctx.drawImage(canvas, 0, top)
    top += canvas.height + PAGE_GAP
  }
  return out.toDataURL("image/png")
}

// ─── 编辑器 ───

/** @param {import("berth").EditorContext} context @param {string} content */
function startEditor(context, content) {
  /** 页面的全部状态。 */
  const model = {
    /** @type {Note} */ note: parseNote(content),
    /** @type {"pen" | "highlighter" | "eraser" | "lasso"} */ tool: "pen",
    color: COLORS[0],
    width: WIDTHS[0],
    /** @type {"lined" | "grid" | "dot" | "blank"} */ paper: "lined",
    zoom: 1,
    /** @type {Page[][]} */ undo: [],
    /** @type {Page[][]} */ redo: [],
    /** @type {{ page: number, strokes: Stroke[] } | null} */ selection: null,
    stylusSeen: readStylusSeen(),
    readOnly: context.readOnly,
  }
  const toolbar = /** @type {HTMLElement} */ (
    document.getElementById("toolbar")
  )
  const scroller = /** @type {HTMLElement} */ (
    document.getElementById("scroller")
  )
  const pagesEl = /** @type {HTMLElement} */ (document.getElementById("pages"))
  const textEl = /** @type {HTMLDetailsElement} */ (
    document.getElementById("text")
  )
  const dialog = /** @type {HTMLDialogElement} */ (
    document.getElementById("import")
  )
  /** 每页的 DOM：底图画布、笔迹 SVG（viewBox = 页面单位） */
  /** @type {{ el: HTMLElement, canvas: HTMLCanvasElement, svg: SVGSVGElement, ink: SVGGElement, overlay: SVGGElement, painted: number }[]} */
  let views = []
  /** @type {WeakMap<Stroke, string>} */
  const paths = new WeakMap()

  // ── 保存 ──
  // 每一笔落下就交给宿主（防抖归宿主）：刷新时宿主先于本页卸载，攒在这里的笔画来不及交出去
  const save = () => context.change(serializeNote(model.note))
  // 外部改写（Agent 写了文字区）：只取文字区，笔迹以打开中的为准，免得并发写丢笔画。
  // 打开后还没动过笔就整份采用：没有要保护的笔画，以自己为准只会把文件写回打开时的样子
  context.onExternalChange((next) => {
    if (model.undo.length === 0 && model.redo.length === 0) {
      model.note = parseNote(next)
      model.selection = null
      renderPages()
      renderText()
      return
    }
    model.note.text = parseNote(next).text
    renderText()
    if (serializeNote(model.note) !== next) save()
  })

  // ── 撤销：整本页面的浅快照（笔迹对象不可变，快照只复制数组） ──
  const snapshot = () =>
    model.note.pages.map((p) => ({ ...p, strokes: [...p.strokes] }))
  /** @param {Page[]} before */
  const commit = (before) => {
    model.undo.push(before)
    if (model.undo.length > HISTORY_LIMIT) model.undo.shift()
    model.redo = []
    save()
    renderToolbar()
  }
  /** @param {"undo" | "redo"} which */
  const step = (which) => {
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

  // ── 渲染 ──
  const fitScale = () => Math.min((scroller.clientWidth - 32) / PAPER.w, 1.6)
  const scale = () => fitScale() * model.zoom

  /** @param {Stroke} stroke */
  const strokeEl = (stroke) => {
    let d = paths.get(stroke)
    if (d === undefined) {
      d = inkStrokePath(stroke)
      paths.set(stroke, d)
    }
    const path = document.createElementNS(SVG_NS, "path")
    path.setAttribute("d", d)
    path.setAttribute("fill", stroke.color)
    if (stroke.tool === "highlighter")
      path.setAttribute("fill-opacity", String(HIGHLIGHTER_OPACITY))
    return path
  }

  /** @param {number} i */
  function renderInk(i) {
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

  function renderPages() {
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
        <button data-act="add-after" data-index="${i}">在后面加页</button>
        <button data-act="delete-page" data-index="${i}" ${model.note.pages.length < 2 ? "disabled" : ""}>删除此页</button>`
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

  /** @param {{ el: HTMLElement, canvas: HTMLCanvasElement, page: Page, s: number }} p */
  function sizePage({ el, canvas, page, s }) {
    el.style.width = `${page.w * s}px`
    el.style.setProperty("--h", `${page.h * s}px`)
    canvas.style.width = `${page.w * s}px`
    canvas.style.height = `${page.h * s}px`
  }

  /** 底图只画看得见的页；缩放后按新清晰度重画。 */
  /** @param {number} i */
  async function paint(i) {
    const view = views[i]
    const page = model.note.pages[i]
    const px = scale() * devicePixelRatio
    if (!view || view.painted === px) return
    view.painted = px
    view.canvas.width = Math.ceil(page.w * px)
    view.canvas.height = Math.ceil(page.h * px)
    await paintBackground(view.canvas, page, px).catch((error) => {
      view.painted = 0
      berth.ui.notify(`底图载入失败：${error}`, "error")
    })
  }
  const visible = new Set()
  const visibility = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const i = Number(
          /** @type {HTMLElement} */ (entry.target).dataset.index
        )
        if (entry.isIntersecting) {
          visible.add(i)
          void paint(i)
        } else visible.delete(i)
      }
    },
    { root: scroller, rootMargin: "600px 0px" }
  )

  let repaintTimer = 0
  /**
   * 缩放到 zoom，(cx, cy)（scroller 内坐标）下的内容不动。
   * @param {number} zoom
   * @param {number} [cx]
   * @param {number} [cy]
   */
  function setZoom(
    zoom,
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
    clearTimeout(repaintTimer)
    repaintTimer = window.setTimeout(
      () => visible.forEach((i) => void paint(i)),
      200
    )
  }

  function renderText() {
    const pre = /** @type {HTMLElement} */ (textEl.querySelector("pre"))
    pre.textContent = model.note.text
    // 没有文字就整块不显示，转写完成后自然出现
    textEl.hidden = !model.note.text
  }

  function renderToolbar() {
    /** @param {string} act @param {import("./icons.js").IconName} name @param {string} label @param {string} [extra] */
    const btn = (act, name, label, extra = "") =>
      `<button data-act="${act}" class="icon-btn" title="${label}" aria-label="${label}" ${extra}>${icon(name)}</button>`
    const tools = /** @type {const} */ ([
      ["pen", "pen", "笔"],
      ["highlighter", "highlighter", "荧光笔"],
      ["eraser", "eraser", "橡皮"],
      ["lasso", "lasso", "套索"],
    ])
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
        `<button data-act="width" data-value="${w}" class="width ${model.width === w ? "on" : ""}" aria-label="粗细 ${w}"><i style="--w:${w * 2 + 2}px"></i></button>`
    ).join("")
    const styles = STYLES.map(
      ([id, label]) =>
        `<option value="${id}" ${model.paper === id ? "selected" : ""}>${label}</option>`
    ).join("")
    toolbar.innerHTML = model.readOnly
      ? `<span class="muted">只读</span>`
      : `<div class="group">
          ${btn("undo", "undo", "撤销", model.undo.length ? "" : "disabled")}
          ${btn("redo", "redo", "重做", model.redo.length ? "" : "disabled")}
        </div>
        <div class="group">${tools}</div>
        <div class="group">${colors}</div>
        <div class="group">${widths}</div>
        ${model.selection?.strokes.length ? `<div class="group">${btn("delete-selection", "trash", "删除选中")}</div>` : ""}
        <div class="group end">
          ${btn("add-page", "addPage", "加页")}
          ${btn("more", "more", "更多", 'popovertarget="more"')}
        </div>
        <div id="more" popover>
          <label>新页纸张 <select data-act="paper">${styles}</select></label>
          <div class="row">
            ${btn("zoom", "zoomOut", "缩小", 'data-value="-1"')}
            ${btn("zoom", "fitWidth", "适应宽度", 'data-value="0"')}
            ${btn("zoom", "zoomIn", "放大", 'data-value="1"')}
          </div>
          <button data-act="import" class="menu-item">${icon("import")}导入 PDF / 图片</button>
          <button data-act="transcribe" class="menu-item">${icon("transcribe")}手写转文字</button>
        </div>`
  }

  // ── 页面增删与导入 ──

  /** @param {number} at 插入位置 @param {Page[]} pages */
  function insertPages(at, pages) {
    const before = snapshot()
    const list = model.note.pages
    // 只有一张空白页时导入：替换掉它
    if (
      list.length === 1 &&
      !list[0].strokes.length &&
      list[0].bg.kind === "paper" &&
      pages.some((p) => p.bg.kind !== "paper")
    ) {
      list.splice(0, 1, ...pages)
    } else list.splice(at, 0, ...pages)
    model.selection = null
    renderPages()
    commit(before)
    views[Math.min(at, views.length - 1)]?.el.scrollIntoView({ block: "start" })
  }

  /** @param {number} i */
  function deletePage(i) {
    if (model.note.pages.length < 2) return
    const before = snapshot()
    model.note.pages.splice(i, 1)
    model.selection = null
    renderPages()
    commit(before)
  }

  /** 当前看得到的第一页（加页、导入插在它后面）。 */
  const currentPage = () =>
    visible.size ? Math.min(...[...visible].filter((i) => isOnScreen(i))) : 0
  /** @param {number} i */
  const isOnScreen = (i) => {
    const r = views[i]?.el.getBoundingClientRect()
    return !!r && r.bottom > 0 && r.top < innerHeight
  }

  /** @param {string} path */
  async function importFile(path) {
    const ext = path.split(".").pop()?.toLowerCase() ?? ""
    try {
      /** @type {Page[]} */
      let pages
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
        berth.ui.notify("只能导入 PDF 和图片", "error")
        return
      }
      insertPages(currentPage() + 1, pages)
    } catch (error) {
      berth.ui.notify(`导入失败：${error}`, "error")
    }
  }

  async function openImport() {
    dialog.innerHTML = `<p class="muted">加载项目里的 PDF 和图片…</p>`
    dialog.showModal()
    try {
      /** @type {string[]} */
      const files = await berth.scripts.run("private/files.js")
      const rows = files
        .map(
          (f) =>
            `<button class="file-row" data-act="import-file" data-value="${esc(f)}">${esc(f)}</button>`
        )
        .join("")
      dialog.innerHTML = `<header><input type="search" placeholder="筛选文件" data-act="filter"><button data-act="close">关闭</button></header>
        <div class="files">${rows || `<p class="muted">项目里没有 PDF 或图片。</p>`}</div>`
    } catch (error) {
      dialog.innerHTML = `<p class="error">${esc(String(error))}</p><button data-act="close">关闭</button>`
    }
  }

  function transcribe() {
    const path = context.path
    void berth.agent
      .run({
        label: "手写转文字",
        prompt: `把手写笔记「${path}」里的手写内容识别成文字。先运行 \`berth tools run notes private/render.js "${path}" /tmp/berth-note.png\` 把整本渲染成图片再看图（路径相对项目根）。识别结果用 Markdown 写进这个文件开头的文字区（「<!-- berth-note」那一行之前），按页分小节，公式用 LaTeX；文字区原有内容保留并更新，不要改动 berth-note 代码块。`,
      })
      .then(() => berth.ui.notify("已交给 Agent 转写"))
      .catch((error) => berth.ui.notify(`转文字失败：${error}`, "error"))
  }

  // ── 手写输入：笔 / 鼠标 / （没见过笔时的）手指写字；见过笔后手指拖动、双指缩放，手掌不理 ──

  /**
   * @typedef {{ id: number, touch: boolean, page: number, before: Page[],
   *   kind: "ink" | "erase" | "lasso" | "move", stroke?: Stroke, erased?: Stroke[], live?: SVGPathElement,
   *   lasso?: number[], from?: [number, number], moved?: Stroke[], frame: number }} Draw
   */
  /** @type {Draw | null} */
  let draw = null
  /** @type {{ id: number, x: number, y: number, top: number, left: number } | null} */
  let pan = null
  /** @type {Map<number, { x: number, y: number }>} */
  const touches = new Map()
  /** @type {{ dist: number, zoom: number } | null} */
  let pinch = null
  const palms = new Set()
  let penUpAt = 0

  /** @param {number} i @param {PointerEvent} e @returns {[number, number]} */
  const toPage = (i, e) => {
    const rect = views[i].svg.getBoundingClientRect()
    const page = model.note.pages[i]
    return [
      ((e.clientX - rect.left) * page.w) / rect.width,
      ((e.clientY - rect.top) * page.h) / rect.height,
    ]
  }

  /** 撤回一次被手掌误触发的书写。 */
  function cancelDraw() {
    if (!draw) return
    cancelAnimationFrame(draw.frame)
    // 回到落笔前；实时笔画、套索线随重画一起清掉
    model.note.pages = draw.before
    renderInk(draw.page)
    palms.add(draw.id)
    draw = null
  }

  /** @param {PointerEvent} e */
  function extend(e) {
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
        for (let i = 0; i < pts.length; i += 2)
          d += `${i ? "L" : "M"}${pts[i]} ${pts[i + 1]}`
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

  /** @param {PointerEvent} e */
  function onDown(e) {
    if (model.readOnly) return
    if (e.pointerType === "pen") {
      if (!model.stylusSeen) rememberStylusSeen()
      model.stylusSeen = true
      // 还没认出笔时手掌先着屏、已经落了墨：这一笔作废
      if (draw?.touch) cancelDraw()
      // 手掌先着屏、已经开始拖：撤回这次拖动
      if (pan) {
        scroller.scrollTop = pan.top
        scroller.scrollLeft = pan.left
        palms.add(pan.id)
        pan = null
      }
    } else if (e.pointerType === "touch") {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (touches.size === 2 && !(draw && !draw.touch)) {
        // 双指：缩放（写到一半的手指笔画作废）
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
    const pageEl = /** @type {HTMLElement | null} */ (
      /** @type {Element} */ (e.target).closest?.(".page")
    )
    if (!pageEl || /** @type {Element} */ (e.target).closest("footer")) return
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
      /** @type {Stroke} */
      const stroke = {
        tool: model.tool === "highlighter" ? "highlighter" : "pen",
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

  /** @param {PointerEvent} e */
  function onMove(e) {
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

  /** @param {PointerEvent} e */
  function onUp(e) {
    touches.delete(e.pointerId)
    if (touches.size < 2) pinch = null
    palms.delete(e.pointerId)
    if (pan && e.pointerId === pan.id) pan = null
    if (draw && e.pointerId === draw.id) {
      if (e.pointerType === "pen") penUpAt = performance.now()
      // 笔被系统手势打断（pointercancel）：已写的保留；手指被取消多半是手掌，作废
      if (e.type === "pointercancel" && draw.touch) cancelDraw()
      else finish()
    }
  }

  pagesEl.addEventListener("pointerdown", onDown)
  // iPad Safari：页面上的触摸（含 Pencil）不交给系统，否则连写短笔画会被识别成双击 / 随手写等手势，
  // 发 pointercancel 把笔画截断。页脚按钮要保留点击
  for (const type of ["touchstart", "touchmove", "touchend"]) {
    pagesEl.addEventListener(
      type,
      (e) => {
        if (!(/** @type {Element} */ (e.target).closest?.("footer")))
          e.preventDefault()
      },
      { passive: false }
    )
  }
  window.addEventListener("pointermove", onMove, { passive: false })
  window.addEventListener("pointerup", onUp)
  window.addEventListener("pointercancel", onUp)
  scroller.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const rect = scroller.getBoundingClientRect()
      setZoom(
        model.zoom * Math.exp(-e.deltaY / 300),
        e.clientX - rect.left,
        e.clientY - rect.top
      )
    },
    { passive: false }
  )
  window.addEventListener("keydown", (e) => {
    if (/** @type {Element} */ (e.target).closest?.("input, select, dialog"))
      return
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
  })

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

  document.addEventListener("click", (e) => {
    const el = /** @type {HTMLElement | null} */ (
      /** @type {Element} */ (e.target).closest?.("[data-act]")
    )
    if (!el) return
    const { act, value, index } = el.dataset
    // 菜单项点完就收起「更多」，免得盖在导入对话框上
    if (el.closest("#more") && el.tagName === "BUTTON" && act !== "zoom")
      document.getElementById("more")?.hidePopover()
    if (act === "tool") {
      model.tool = /** @type {any} */ (value)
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
    } else if (act === "undo" || act === "redo") step(act)
    else if (act === "delete-selection") deleteSelection()
    else if (act === "add-page")
      insertPages(currentPage() + 1, [paperPage(model.paper)])
    else if (act === "add-after")
      insertPages(Number(index) + 1, [paperPage(model.paper)])
    else if (act === "delete-page") deletePage(Number(index))
    else if (act === "import") void openImport()
    else if (act === "import-file") {
      dialog.close()
      void importFile(String(value))
    } else if (act === "close") dialog.close()
    else if (act === "transcribe") transcribe()
    else if (act === "zoom")
      setZoom(
        Number(value) === 0 ? 1 : model.zoom * (Number(value) > 0 ? 1.25 : 0.8)
      )
  })
  document.addEventListener("change", (e) => {
    const el = /** @type {HTMLSelectElement} */ (e.target)
    if (el.dataset.act === "paper") model.paper = /** @type {any} */ (el.value)
  })
  document.addEventListener("input", (e) => {
    const el = /** @type {HTMLInputElement} */ (e.target)
    if (el.dataset.act !== "filter") return
    const q = el.value.toLowerCase()
    for (const row of dialog.querySelectorAll(".file-row")) {
      /** @type {HTMLElement} */ row.hidden = !row.textContent
        ?.toLowerCase()
        .includes(q)
    }
  })
  // 从文件树拖进来：导入 PDF / 图片
  context.onDrop((item) => {
    if (item.kind === "file") void importFile(item.path)
  })
  new ResizeObserver(() => {
    const s = scale()
    views.forEach((v, i) =>
      sizePage({ el: v.el, canvas: v.canvas, page: model.note.pages[i], s })
    )
    clearTimeout(repaintTimer)
    repaintTimer = window.setTimeout(
      () => visible.forEach((i) => void paint(i)),
      200
    )
  }).observe(scroller)

  renderToolbar()
  renderText()
  renderPages()
}

function readStylusSeen() {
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

/** @param {string} text */
function esc(text) {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

void (async () => {
  await berth.ready
  const context = berth.ui.context
  if (context.kind !== "editor") return
  if (context.mode === "embed") {
    context.onRender(({ content }) => renderNote(content))
    return
  }
  startEditor(context, await context.load())
})()
