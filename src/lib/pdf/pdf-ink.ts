import { getStroke } from "perfect-freehand"
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist"

/**
 * PDF 手写的数据模型。笔迹存为文件里的标准 Ink 批注（InkList 折线 + 线宽 + 颜色 + 透明度），
 * 别的阅读器和 Agent 都能读到；Berth 打开时把文件里的 Ink 批注接管过来自己画，
 * 这样才能擦除、撤销，保存时再用 pdf.js 的 saveDocument 写回。
 */

/** pdf.js `AnnotationEditorType.INK`：注释类型和新建批注都用这个值。 */
const INK_ANNOTATION_TYPE = 15

export type InkTool = "pen" | "highlighter"

export interface InkStroke {
  tool: InkTool
  /** `#rrggbb` */
  color: string
  /** PDF 坐标单位下的线宽，就是写进文件的 BS/W */
  width: number
  /** PDF 坐标 `[x, y, 压力, x, y, 压力, …]`；没有压力的输入记 0.5 */
  points: number[]
  /** 来自文件的笔迹：所属 Ink 批注的 ref（如 `12R`），新写的没有 */
  annotationId?: string
  popupRef?: string
}

export const HIGHLIGHTER_OPACITY = 0.35

// ─── 文件 Ink 批注的接管 ───

interface InkOwnership {
  /** 某页文件里的 Ink 笔迹（0 起页号）；页面加载时已经取好 */
  pageInk(pageIndex: number): Promise<InkStroke[]>
}

const ownerships = new WeakMap<PDFDocumentProxy, InkOwnership>()

interface InkAnnotationData {
  annotationType: number
  id: string
  it?: string
  inkLists?: ArrayLike<number>[]
  color?: ArrayLike<number> | null
  opacity?: number
  borderStyle?: { width?: number }
  popupRef?: string | null
}

function toHex(color: ArrayLike<number> | null | undefined): string {
  if (!color || color.length < 3) return "#000000"
  return `#${Array.from(color)
    .slice(0, 3)
    .map((c) => Math.round(c).toString(16).padStart(2, "0"))
    .join("")}`
}

export function inkStrokesFromAnnotations(
  annotations: InkAnnotationData[]
): InkStroke[] {
  const strokes: InkStroke[] = []
  for (const annotation of annotations) {
    // pdf.js 自由高亮也存成 Ink（IT=InkHighlight），InkList 是轮廓不是笔迹，不接管
    if (
      annotation.annotationType !== INK_ANNOTATION_TYPE ||
      annotation.it === "InkHighlight"
    )
      continue
    const opacity = annotation.opacity ?? 1
    for (const list of annotation.inkLists ?? []) {
      const points: number[] = []
      for (let i = 0; i + 1 < list.length; i += 2) {
        points.push(list[i], list[i + 1], 0.5)
      }
      if (points.length === 0) continue
      strokes.push({
        tool: opacity < 1 ? "highlighter" : "pen",
        color: toHex(annotation.color),
        width: annotation.borderStyle?.width || 1,
        points,
        annotationId: annotation.id,
        popupRef: annotation.popupRef ?? "",
      })
    }
  }
  return strokes
}

/**
 * 接管文档里的 Ink 批注：每页加载时顺带取出它的 Ink 笔迹，并让 pdf.js 画页面时跳过它们
 * （否则擦掉的笔迹还留在页面底图上）。同一份文档只装一次。
 */
export function installInkOwnership(document: PDFDocumentProxy): InkOwnership {
  const existing = ownerships.get(document)
  if (existing) return existing

  const byPage = new Map<number, Promise<InkStroke[]>>()
  const hidden = new Set<string>()
  let hiddenHash = ""
  // ponytail: 借 pdf.js 「编辑中的批注不画进底图」这条路（worker 按 modifiedIds 跳过），
  // 实例上盖掉 getter；pdf.js 升级改了这条路要跟着看。
  Object.defineProperty(document.annotationStorage, "modifiedIds", {
    configurable: true,
    get: () => ({ ids: hidden, hash: hiddenHash }),
  })

  const load = (page: PDFPageProxy) => {
    let pending = byPage.get(page._pageIndex)
    if (!pending) {
      pending = Promise.resolve()
        .then(() => page.getAnnotations())
        .then((annotations) => {
          const strokes = inkStrokesFromAnnotations(
            annotations as InkAnnotationData[]
          )
          for (const stroke of strokes) hidden.add(stroke.annotationId!)
          if (strokes.length) hiddenHash = [...hidden].join(",")
          return strokes
        })
        .catch(() => [])
      byPage.set(page._pageIndex, pending)
    }
    return pending
  }

  // 页面交给 viewer 之前先把 Ink 取完：这样第一次画底图就已经跳过它们，不用重画
  const getPage = document.getPage.bind(document)
  document.getPage = ((pageNumber: number) =>
    getPage(pageNumber).then(async (page) => {
      if (page) await load(page)
      return page
    })) as PDFDocumentProxy["getPage"]

  const ownership: InkOwnership = {
    pageInk: (pageIndex) =>
      byPage.get(pageIndex) ??
      document.getPage(pageIndex + 1).then(() => byPage.get(pageIndex)!),
  }
  ownerships.set(document, ownership)
  return ownership
}

// ─── 绘制 ───

/** 笔迹轮廓的 SVG path（PDF 坐标）。荧光笔不随压力变粗细。 */
export function inkStrokePath(stroke: InkStroke): string {
  const input: [number, number, number][] = []
  for (let i = 0; i + 2 < stroke.points.length; i += 3) {
    input.push([stroke.points[i], stroke.points[i + 1], stroke.points[i + 2]])
  }
  const outline = getStroke(input, {
    size: stroke.width,
    thinning: stroke.tool === "pen" ? 0.6 : 0,
    smoothing: 0.5,
    streamline: 0.4,
    simulatePressure: false,
  })
  if (outline.length < 2) return ""
  // perfect-freehand 文档里的写法：轮廓点之间用二次曲线连成闭合路径
  let d = `M${outline[0][0]} ${outline[0][1]} Q`
  for (let i = 0; i < outline.length; i++) {
    const [x0, y0] = outline[i]
    const [x1, y1] = outline[(i + 1) % outline.length]
    d += `${x0} ${y0} ${(x0 + x1) / 2} ${(y0 + y1) / 2} `
  }
  return `${d}Z`
}

/** 点 (x, y) 离笔迹不超过 radius（PDF 单位）就算擦到。 */
export function inkStrokeHit(
  stroke: InkStroke,
  x: number,
  y: number,
  radius: number
): boolean {
  const reach = radius + stroke.width / 2
  const reach2 = reach * reach
  const p = stroke.points
  if (p.length === 3) return (p[0] - x) ** 2 + (p[1] - y) ** 2 <= reach2
  for (let i = 0; i + 5 < p.length; i += 3) {
    const ax = p[i]
    const ay = p[i + 1]
    const dx = p[i + 3] - ax
    const dy = p[i + 4] - ay
    const len2 = dx * dx + dy * dy
    const t =
      len2 === 0
        ? 0
        : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2))
    if ((ax + t * dx - x) ** 2 + (ay + t * dy - y) ** 2 <= reach2) return true
  }
  return false
}

// ─── 保存 ───

function hexToRgb(hex: string): number[] {
  const value = parseInt(hex.slice(1), 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

/**
 * 算出要交给 pdf.js `annotationStorage` 的改动：文件里的 Ink 批注只要少了一笔就整条删掉，
 * 剩下的笔和新写的笔各写成一条新 Ink 批注。没变的文件批注不动。
 */
export function inkStorageChanges(
  original: Map<number, InkStroke[]>,
  current: Map<number, InkStroke[]>
): Record<string, unknown>[] {
  const changes: Record<string, unknown>[] = []
  for (const [pageIndex, before] of original) {
    const now = new Set(current.get(pageIndex) ?? [])
    const lost = new Map<string, string>()
    for (const stroke of before) {
      if (!now.has(stroke))
        lost.set(stroke.annotationId!, stroke.popupRef ?? "")
    }
    for (const [id, popupRef] of lost) {
      changes.push({ id, deleted: true, pageIndex, popupRef })
    }
    for (const stroke of current.get(pageIndex) ?? []) {
      if (stroke.annotationId && !lost.has(stroke.annotationId)) continue
      changes.push(serializeStroke(stroke, pageIndex))
    }
  }
  for (const [pageIndex, strokes] of current) {
    if (original.has(pageIndex)) continue
    for (const stroke of strokes)
      changes.push(serializeStroke(stroke, pageIndex))
  }
  return changes
}

/** pdf.js `InkEditor.serialize()` 的同款结构，worker 据此新建 Ink 批注和外观流。 */
function serializeStroke(stroke: InkStroke, pageIndex: number) {
  const points: number[] = []
  const line: number[] = []
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i + 1 < stroke.points.length; i += 3) {
    const x = stroke.points[i]
    const y = stroke.points[i + 1]
    points.push(x, y)
    // 外观流的折线段：前四个 NaN 表示「直线到 (x, y)」而不是贝塞尔
    line.push(NaN, NaN, NaN, NaN, x, y)
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    maxX = Math.max(maxX, x)
    maxY = Math.max(maxY, y)
  }
  // pdf.js 读回时线宽超过 Rect 半高就当 1，留够边
  const pad = stroke.width * 2
  return {
    annotationType: INK_ANNOTATION_TYPE,
    pageIndex,
    rect: [minX - pad, minY - pad, maxX + pad, maxY + pad],
    rotation: 0,
    structTreeParentId: null,
    popupRef: "",
    color: hexToRgb(stroke.color),
    opacity: stroke.tool === "highlighter" ? HIGHLIGHTER_OPACITY : 1,
    thickness: stroke.width,
    paths: { lines: [line], points: [points] },
  }
}
