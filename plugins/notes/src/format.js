// @ts-check
// `.note.md` 文件格式：前面是普通 Markdown（文字区：标题、Agent 转写的文字，插件原样保留），
// 末尾一个 ```berth-note 代码块存手写数据（页面、底图、笔迹）。格式说明见 ../usage.md。

const FENCE = "```berth-note"
const MARKER =
  "<!-- berth-note: 下面是手写数据，由「笔记」插件读写，不要手改 -->"

/** A4 竖版，PDF 点 */
export const PAPER = { w: 595, h: 842 }

/**
 * @typedef {{ kind: "paper", style: "blank" | "lined" | "grid" | "dot" }
 *   | { kind: "pdf", src: string, page: number }
 *   | { kind: "image", src: string }} Background
 * @typedef {{ tool: "pen" | "highlighter", color: string, width: number, points: number[] }} Stroke
 * @typedef {{ w: number, h: number, bg: Background, strokes: Stroke[] }} Page
 * @typedef {{ text: string, pages: Page[] }} Note
 */

/** @param {Background["style"]} [style] @returns {Page} */
export function paperPage(style = "lined") {
  return { ...PAPER, bg: { kind: "paper", style }, strokes: [] }
}

/**
 * @param {string} content
 * @returns {Note}
 */
export function parseNote(content) {
  const start = content.lastIndexOf(`\n${FENCE}\n`)
  const begin =
    start >= 0 ? start : content.startsWith(`${FENCE}\n`) ? -1 : null
  if (begin === null) {
    return { text: content, pages: [paperPage()] }
  }
  const bodyStart = begin + FENCE.length + 2
  const end = content.indexOf("\n```", bodyStart - 1)
  const data = JSON.parse(content.slice(bodyStart, end < 0 ? undefined : end))
  const text = content
    .slice(0, Math.max(begin, 0))
    .replace(MARKER, "")
    .trimEnd()
  const pages =
    Array.isArray(data.pages) && data.pages.length ? data.pages : [paperPage()]
  return { text, pages }
}

/** @param {number} n @param {number} digits */
const round = (n, digits) => {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

/**
 * @param {Note} note
 * @returns {string}
 */
export function serializeNote(note) {
  const pages = note.pages.map((page) => ({
    ...page,
    strokes: page.strokes.map((s) => ({
      ...s,
      // 坐标留 1 位小数、压力 2 位：肉眼无差，文件小一半以上
      points: s.points.map((v, i) => round(v, i % 3 === 2 ? 2 : 1)),
    })),
  }))
  const text = note.text.trimEnd()
  // ponytail: 笔迹整段 JSON 明文，几十页手写会到 MB 级；嫌大再换增量 / 压缩编码。
  const json = JSON.stringify({ v: 1, pages })
  return `${text ? `${text}\n\n` : ""}${MARKER}\n${FENCE}\n${json}\n\`\`\`\n`
}
