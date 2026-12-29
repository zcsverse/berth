import type { PdfHighlightRect } from "./pdf-highlight-store"

const SAME_LINE_TOLERANCE = 0.006

type SelectionLine = {
  left: number
  right: number
  top: number
  bottom: number
  centerY: number
}

function cleanFloat(value: number): number {
  return Math.round(value * 1e8) / 1e8
}

/**
 * 把同一视觉行中被空格或 span 拆开的选区片段合并成一条连续色块。
 * 水平间隔超过一个行高就不再是词间空格，而是栏间距或表格列，不跨过去连。
 * `pageAspect`（页高 / 页宽）把归一化的行高换算到宽度坐标。
 */
export function mergePdfSelectionRects(
  rects: PdfHighlightRect[],
  pageAspect = 1
): PdfHighlightRect[] {
  const lines: SelectionLine[] = []
  // 从左到右扫，处理到某片段时它左边的邻居都已入行，只需看行尾到它的间隔。
  const sorted = [...rects]
    .filter((rect) => rect.w > 0 && rect.h > 0)
    .sort((left, right) => left.x - right.x || left.y - right.y)

  for (const rect of sorted) {
    const top = rect.y
    const bottom = rect.y + rect.h
    const centerY = (top + bottom) / 2
    const line = lines.find(
      (candidate) =>
        rect.x - candidate.right <=
          Math.max(candidate.bottom - candidate.top, rect.h) * pageAspect &&
        Math.abs(candidate.centerY - centerY) <=
          Math.max(
            SAME_LINE_TOLERANCE,
            Math.min(candidate.bottom - candidate.top, rect.h) * 0.75
          )
    )

    if (line) {
      line.right = Math.max(line.right, rect.x + rect.w)
      line.top = Math.min(line.top, top)
      line.bottom = Math.max(line.bottom, bottom)
      line.centerY = (line.top + line.bottom) / 2
      continue
    }

    lines.push({
      left: rect.x,
      right: rect.x + rect.w,
      top,
      bottom,
      centerY,
    })
  }

  lines.sort((left, right) => left.top - right.top || left.left - right.left)
  // 行框常比行距高，上下两行会压住一条边；色块半透明，压住处颜色加深，裁到相接。
  lines.forEach((upper, index) => {
    for (const lower of lines.slice(index + 1)) {
      if (lower.left >= upper.right || upper.left >= lower.right) continue
      if (lower.top < upper.bottom && upper.bottom < lower.bottom)
        upper.bottom = Math.max(upper.top, lower.top)
    }
  })

  return lines
    .filter((line) => line.bottom > line.top)
    .map((line) => ({
      x: cleanFloat(line.left),
      y: cleanFloat(line.top),
      w: cleanFloat(line.right - line.left),
      h: cleanFloat(line.bottom - line.top),
    }))
}
