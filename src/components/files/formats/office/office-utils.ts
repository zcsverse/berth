import { extractAppCommandError } from "@/lib/app-error"
import type { OfficeEditOp, OfficeFormat, OfficeTextFormat } from "@/lib/api"

/** 单个待保存编辑项（以元素 `data-path` 为键）。 */
export interface PendingOfficeEdit {
  path: string
  /** 修改后的纯文本（若未修改文本则为 undefined） */
  text?: string
  /** 修改后的基础格式 */
  format?: OfficeTextFormat
  /** 修改后的单元格原始值（Excel） */
  cellValue?: unknown
}

export type OfficeErrorKind =
  | "encryptedOrLegacy"
  | "corrupted"
  | "tooLarge"
  | "conflict"

/** 根据文件名后缀识别 OOXML 格式。 */
export function officeFormatFromPath(path: string): OfficeFormat | null {
  const lower = path.toLowerCase()
  if (lower.endsWith(".docx")) return "docx"
  if (lower.endsWith(".pptx")) return "pptx"
  if (lower.endsWith(".xlsx")) return "xlsx"
  return null
}

type Uint8ArrayWithFromBase64 = Uint8ArrayConstructor & {
  fromBase64?: (base64: string) => Uint8Array
}

/** 将 base64 字符串解码为 `Uint8Array`（优先走原生 `Uint8Array.fromBase64`）。 */
export function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const ctor = Uint8Array as Uint8ArrayWithFromBase64
  if (typeof ctor.fromBase64 === "function") {
    return ctor.fromBase64(base64)
  }
  const binary = atob(base64)
  const len = binary.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

const OFFICE_EDITOR_STYLESHEETS = {
  docx: {
    attr: "data-berth-docx-editor-css",
    href: "/docx-editor/styles.css",
  },
  pptx: {
    attr: "data-berth-pptx-editor-css",
    href: "/pptx-editor/styles.css",
  },
} as const

/** 幂等注入 Word / PPT 原生编辑器预编译样式表（可提前与文件读取并行触发）。 */
export function ensureOfficeEditorStylesheet(format: "docx" | "pptx"): void {
  if (typeof document === "undefined") return
  const { attr, href } = OFFICE_EDITOR_STYLESHEETS[format]
  if (document.head.querySelector(`link[${attr}="true"]`)) return
  const link = document.createElement("link")
  link.rel = "stylesheet"
  link.href = href
  link.setAttribute(attr, "true")
  document.head.appendChild(link)
}

/** 将 `Uint8Array` 分块安全编码为 base64 字符串（避免大文件触发调用栈溢出）。 */
export function encodeUint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length))
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(""))
}

/** 从插件多语言 label 字段中解析当前语言标签。 */
export function resolveLocalizedActionLabel(
  label: string | Record<string, string>,
  locale: string
): string {
  if (typeof label === "string") return label
  const normalized = locale.toLowerCase()
  if (label[locale]) return label[locale]
  if (normalized.startsWith("zh")) {
    return (
      label["zh-CN"] ??
      label["zh"] ??
      label["en"] ??
      Object.values(label)[0] ??
      ""
    )
  }
  return label["en"] ?? Object.values(label)[0] ?? ""
}

/** 识别后端返回的 Office 错误 i18n key。 */
export function resolveOfficeErrorKind(err: unknown): OfficeErrorKind | null {
  const appErr = extractAppCommandError(err)
  switch (appErr?.i18n_key) {
    case "office.errors.encryptedOrLegacy":
      return "encryptedOrLegacy"
    case "office.errors.corrupted":
      return "corrupted"
    case "office.errors.tooLarge":
      return "tooLarge"
    case "office.errors.conflict":
      return "conflict"
    default:
      return null
  }
}

/** 列序号（1-based）转 Excel 列字母，如 1 -> A, 27 -> AA。 */
export function colIndexToLetters(col: number): string {
  let n = Math.max(1, Math.floor(col))
  let out = ""
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

/** Excel 列字母转列序号（1-based），如 A -> 1, AA -> 27。 */
export function colLettersToIndex(letters: string): number {
  let acc = 0
  for (const ch of letters.toUpperCase()) {
    const code = ch.charCodeAt(0)
    if (code < 65 || code > 90) return 0
    acc = acc * 26 + (code - 64)
  }
  return acc
}

/** 解析 `/sheet[Summary]/cell[B2]` 为结构化坐标。 */
export function parseXlsxCellPath(
  path: string
): { sheet: string; cell: string; row: number; col: number } | null {
  const match = /^\/sheet\[([^\]]+)\]\/cell\[([A-Za-z]+)(\d+)\]$/.exec(path)
  if (!match) return null
  const sheet = match[1]
  const colLetters = match[2].toUpperCase()
  const row = Number(match[3])
  const col = colLettersToIndex(colLetters)
  if (!Number.isFinite(row) || row < 1 || col < 1) return null
  return { sheet, cell: `${colLetters}${row}`, row, col }
}

/** 将用户输入的单元格文本自动识别为数字/布尔/公式/字符串。 */
export function parseCellInputValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === "") return ""
  if (trimmed.startsWith("=")) return trimmed
  if (trimmed.toLowerCase() === "true") return true
  if (trimmed.toLowerCase() === "false") return false
  const num = Number(trimmed)
  if (!Number.isNaN(num) && Number.isFinite(num) && trimmed === String(num)) {
    return num
  }
  return raw
}

/** 将前端待保存编辑表转为后端 `OfficeEditOp[]`。 */
export function buildOfficeEditOps(
  format: OfficeFormat,
  pendingEdits: ReadonlyMap<string, PendingOfficeEdit>
): OfficeEditOp[] {
  const ops: OfficeEditOp[] = []
  for (const edit of pendingEdits.values()) {
    if (format === "xlsx") {
      if (edit.cellValue !== undefined) {
        ops.push({ op: "set_cell", path: edit.path, value: edit.cellValue })
      } else if (edit.text !== undefined) {
        ops.push({
          op: "set_cell",
          path: edit.path,
          value: parseCellInputValue(edit.text),
        })
      }
      continue
    }

    const hasFormat =
      edit.format !== undefined && Object.keys(edit.format).length > 0
    if (edit.text !== undefined) {
      ops.push({
        op: "set_text",
        path: edit.path,
        text: edit.text,
        ...(hasFormat ? { format: edit.format } : {}),
      })
    } else if (hasFormat && edit.format) {
      ops.push({
        op: "set_format",
        path: edit.path,
        format: edit.format,
      })
    }
  }
  return ops
}

/** 标准化路径用于跨平台比较（统一正斜杠、去尾斜杠）。 */
export function normalizeComparePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}
