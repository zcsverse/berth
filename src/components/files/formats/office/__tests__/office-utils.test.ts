import { describe, expect, it } from "vitest"
import {
  buildOfficeEditOps,
  colIndexToLetters,
  colLettersToIndex,
  decodeBase64ToUint8Array,
  encodeUint8ArrayToBase64,
  officeFormatFromPath,
  parseCellInputValue,
  parseXlsxCellPath,
  resolveLocalizedActionLabel,
  resolveOfficeErrorKind,
  type PendingOfficeEdit,
} from "../office-utils"

describe("office-utils", () => {
  it("recognizes OOXML formats by file extension", () => {
    expect(officeFormatFromPath("docs/report.DOCX")).toBe("docx")
    expect(officeFormatFromPath("deck.pptx")).toBe("pptx")
    expect(officeFormatFromPath("budget.xlsx")).toBe("xlsx")
    expect(officeFormatFromPath("legacy.doc")).toBeNull()
  })

  it("round-trips base64 encoding and decoding for multi-chunk binary payloads", () => {
    const raw = new Uint8Array(70000)
    for (let i = 0; i < raw.length; i += 1) {
      raw[i] = i % 251
    }
    const encoded = encodeUint8ArrayToBase64(raw)
    const decoded = decodeBase64ToUint8Array(encoded)
    expect(decoded.length).toBe(raw.length)
    expect(decoded[0]).toBe(raw[0])
    expect(decoded[40000]).toBe(raw[40000])
    expect(decoded[69999]).toBe(raw[69999])
  })

  it("converts Excel column indices and parses cell paths", () => {
    expect(colIndexToLetters(1)).toBe("A")
    expect(colIndexToLetters(27)).toBe("AA")
    expect(colLettersToIndex("B")).toBe(2)
    expect(colLettersToIndex("AA")).toBe(27)

    expect(parseXlsxCellPath("/sheet[Summary]/cell[B2]")).toEqual({
      sheet: "Summary",
      cell: "B2",
      row: 2,
      col: 2,
    })
    expect(parseXlsxCellPath("/body/p[1]")).toBeNull()
  })

  it("parses cell input values into numbers, booleans, formulas, or strings", () => {
    expect(parseCellInputValue("42")).toBe(42)
    expect(parseCellInputValue("true")).toBe(true)
    expect(parseCellInputValue("=SUM(A1:A3)")).toBe("=SUM(A1:A3)")
    expect(parseCellInputValue("Hello")).toBe("Hello")
  })

  it("builds OfficeEditOp arrays for xlsx", () => {
    const xlsxEdits = new Map<string, PendingOfficeEdit>([
      [
        "/sheet[Summary]/cell[B2]",
        { path: "/sheet[Summary]/cell[B2]", text: "1500", cellValue: 1500 },
      ],
    ])
    expect(buildOfficeEditOps("xlsx", xlsxEdits)).toEqual([
      { op: "set_cell", path: "/sheet[Summary]/cell[B2]", value: 1500 },
    ])
  })

  it("resolves localized plugin action labels and backend error kinds", () => {
    const label = { en: "Indent 2 chars", "zh-CN": "首行缩进两字符" }
    expect(resolveLocalizedActionLabel(label, "zh-CN")).toBe("首行缩进两字符")
    expect(resolveLocalizedActionLabel(label, "en")).toBe("Indent 2 chars")
    expect(resolveLocalizedActionLabel("Plain", "en")).toBe("Plain")

    expect(
      resolveOfficeErrorKind({
        code: "invalid_input",
        message: "conflict",
        i18n_key: "office.errors.conflict",
      })
    ).toBe("conflict")
    expect(
      resolveOfficeErrorKind({
        code: "invalid_input",
        message: "encrypted",
        i18n_key: "office.errors.encryptedOrLegacy",
      })
    ).toBe("encryptedOrLegacy")
  })
})
