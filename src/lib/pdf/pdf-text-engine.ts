/**
 * PDF 里的字在哪、写的是什么，都问 EmbedPDF 的引擎（PDFium）；页面仍由 pdf.js 画。
 * 引擎约占一百多 MB，所以开始选字才启动，一段时间不选或没有 PDF 在用就整个关掉。
 */
import type {
  DocumentHandle,
  LocalEngine,
  PageLayout,
  TextLayout,
  TextRange,
} from "@embedpdf/engine"

import type { PdfHighlightRect } from "./pdf-highlight-store"

const IDLE_MS = 2 * 60 * 1000

export interface PdfTextSource {
  getData(): Promise<Uint8Array>
  password?: string
}

/** 一页的文字；坐标都是 0–1，相对页面显示出来的左上角。 */
export interface PdfPageText {
  charCount: number
  charAt(x: number, y: number): number | null
  wordAt(index: number): TextRange | null
  lineAt(index: number): TextRange | null
  rects(range: TextRange): PdfHighlightRect[]
}

let engine: Promise<LocalEngine> | null = null
let engineUsers = 0

async function acquireEngine(): Promise<LocalEngine> {
  engineUsers += 1
  engine ??= import("@embedpdf/engine").then(({ localEngine }) => localEngine())
  return engine
}

async function releaseEngine(): Promise<void> {
  engineUsers -= 1
  if (engineUsers > 0) return
  const closing = engine
  engine = null
  await closing?.then((local) => local.destroy()).catch(() => undefined)
}

type OpenedDocument = {
  handle: DocumentHandle
  pages: readonly PageLayout[]
  pageText(page: PageLayout, layout: TextLayout): PdfPageText
}

async function openDocument(source: PdfTextSource): Promise<OpenedDocument> {
  const [local, { pageTransform }, bytes] = await Promise.all([
    acquireEngine(),
    import("@embedpdf/engine"),
    source.getData(),
  ])
  const handle = await local.open(
    { kind: "bytes", bytes },
    {
      password: source.password,
      // 和 pdf.js 一样不理会文件里的「禁止复制」标志；只要这几项权限
      scope: ["doc.open", "doc.text.select", "doc.text.copy"],
    }
  )
  const { pages } = await handle.pages.list()
  return {
    handle,
    pages,
    pageText(page, layout) {
      const view = pageTransform(page, {
        viewport: { kind: "width", width: 1000 },
        rotation: page.rotation,
      })
      return {
        charCount: layout.charCount,
        charAt: (x, y) =>
          layout.charAt(
            view.pixelsToPage({ x: x * view.width, y: y * view.height })
          ),
        wordAt: (index) => layout.wordAt(index),
        lineAt: (index) => layout.lineAt(index),
        rects: (range) =>
          layout.segments(range).map(({ rect }) => {
            const box = view.pageToPixels(rect)
            return {
              x: box.x / view.width,
              y: box.y / view.height,
              w: box.width / view.width,
              h: box.height / view.height,
            }
          }),
      }
    },
  }
}

export function openPdfText(source: PdfTextSource) {
  let opened: Promise<OpenedDocument> | null = null
  const pages = new Map<number, Promise<PdfPageText>>()
  const ready = new Map<number, PdfPageText>()
  let idle: ReturnType<typeof setTimeout> | null = null

  const close = async () => {
    if (idle !== null) clearTimeout(idle)
    idle = null
    const closing = opened
    opened = null
    pages.clear()
    ready.clear()
    if (!closing) return
    await closing.then(({ handle }) => handle.close()).catch(() => undefined)
    await releaseEngine()
  }

  const document = () => {
    if (idle !== null) clearTimeout(idle)
    idle = setTimeout(() => void close(), IDLE_MS)
    return (opened ??= openDocument(source))
  }

  const pageAt = ({ pages: list }: OpenedDocument, pageNumber: number) => {
    const page = list[pageNumber - 1]
    if (!page) throw new Error(`PDF page ${pageNumber} not found`)
    return page
  }

  return {
    /** 已经读到的页；空闲释放后要重新读。 */
    loaded: (pageNumber: number) => ready.get(pageNumber),
    /** 1-based 页码 */
    page(pageNumber: number): Promise<PdfPageText> {
      const opening = document()
      let loading = pages.get(pageNumber)
      if (!loading) {
        loading = opening.then(async (doc) => {
          const page = pageAt(doc, pageNumber)
          const layout = await doc.handle.page(page.ref).text.layout()
          const text = doc.pageText(page, layout)
          if (pages.get(pageNumber) === loading) ready.set(pageNumber, text)
          return text
        })
        pages.set(pageNumber, loading)
      }
      return loading
    },
    async read(pageNumber: number, range: TextRange): Promise<string> {
      const doc = await document()
      return doc.handle.page(pageAt(doc, pageNumber).ref).text.slice(range)
    },
    close,
  }
}

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/

/**
 * 把一段话里的换行接上，复制出来直接能翻译。断词引擎已经接好。
 * ponytail: 段落按「句末标点且明显比别的行短」认，写满整行的段尾会和下一段接在一起；要更准得看行的位置。
 */
export function joinPdfLines(text: string): string {
  const lines = text.split(/\r?\n/)
  const widest = Math.max(...lines.map((line) => line.length))
  return lines.reduce((joined, line, index) => {
    const previous = lines[index - 1].trimEnd()
    if (
      /[.!?:。！？：]["”’)）]?$/.test(previous) &&
      previous.length < widest * 0.85
    )
      return `${joined}\n${line}`
    const gap =
      CJK.test(previous.slice(-1)) && CJK.test(line.slice(0, 1)) ? "" : " "
    return joined.trimEnd() + gap + line
  })
}
