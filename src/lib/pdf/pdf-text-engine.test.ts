// @vitest-environment node
import { afterAll, describe, expect, it } from "vitest"

import { joinPdfLines, openPdfText } from "./pdf-text-engine"

/** 双栏一页：先写完左栏再写右栏，左栏第 3 行伸进栏缝，和真实论文一样。 */
function twoColumnPdf(rotate = 0): Uint8Array {
  const line = (text: string, x: number, row: number) =>
    `BT /F1 10 Tf ${x} ${700 - row * 12} Td (${text}) Tj ET\n`
  let content = ""
  for (let row = 0; row < 6; row++)
    content += line(
      row === 2
        ? "left 2 is a table cell that runs far out of its own column"
        : `left ${row} text of the first column`,
      72,
      row
    )
  for (let row = 0; row < 6; row++)
    content += line(`right ${row} text of the second column`, 312, row)
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate ${rotate} /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  let file = "%PDF-1.4\n"
  const offsets = objects.map((body, index) => {
    const offset = file.length
    file += `${index + 1} 0 obj\n${body}\nendobj\n`
    return offset
  })
  const xref = file.length
  file += `xref\n0 6\n0000000000 65535 f \n${offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return new TextEncoder().encode(file)
}

/** AES-256 加密，不要密码，权限只给了打印。 */
const COPY_FORBIDDEN_PDF =
  "JVBERi0xLjcKJcK1wrYKJSBXcml0dGVuIGJ5IE11UERGIDEuMjcuMgoKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFIvSW5mbzw8L1Byb2R1Y2VyPEJFQjYwN0YyRkM4QUUzQkMzMDhCNEY5OTkwRkE5MjkzMzc1OTU4NkJBQjc1QzMxOEU5RUM1QjFGNjMzNzMwODk+Pj4+PgplbmRvYmoKCjIgMCBvYmoKPDwvVHlwZS9QYWdlcy9Db3VudCAxL0tpZHNbNCAwIFJdPj4KZW5kb2JqCgozIDAgb2JqCjw8L0ZvbnQ8PC9oZWx2IDUgMCBSPj4+PgplbmRvYmoKCjQgMCBvYmoKPDwvVHlwZS9QYWdlL01lZGlhQm94WzAgMCAyMDAgMTAwXS9Sb3RhdGUgMC9SZXNvdXJjZXMgMyAwIFIvUGFyZW50IDIgMCBSL0NvbnRlbnRzWzYgMCBSXT4+CmVuZG9iagoKNSAwIG9iago8PC9UeXBlL0ZvbnQvU3VidHlwZS9UeXBlMS9CYXNlRm9udC9IZWx2ZXRpY2EvRW5jb2RpbmcvV2luQW5zaUVuY29kaW5nPj4KZW5kb2JqCgo2IDAgb2JqCjw8L0xlbmd0aCAxMTIvRmlsdGVyL0ZsYXRlRGVjb2RlPj4Kc3RyZWFtCjPHsTI0d6otfyFKPTuSqwyiTBq+LU0RnVDMmtNcO4c6oicZwSdMHMe5dcdmOiitTkBEnTSQdk8d/OqQnFIOy8k0PtdhapHQGFgV9mn5LQifjfYTk1wNqyPxNoCMPv5DafrGxCHV6RktA4oj6Vh9tfUKZW5kc3RyZWFtCmVuZG9iagoKeHJlZgowIDcKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDQyIDAwMDAwIG4gCjAwMDAwMDAxNzIgMDAwMDAgbiAKMDAwMDAwMDIyNCAwMDAwMCBuIAowMDAwMDAwMjY1IDAwMDAwIG4gCjAwMDAwMDAzNzIgMDAwMDAgbiAKMDAwMDAwMDQ2MSAwMDAwMCBuIAoKdHJhaWxlcgo8PC9TaXplIDcvUm9vdCAxIDAgUi9JRFs8QzJBRjZEQzJCM0MyODYyMTZGQzJBMkMzQjMxQjAxMTE+PDA0NkVCMTRBRTM3NkEyMDJEQjBBNjNBOTE0ODYyNDQzPl0vRW5jcnlwdDw8L0ZpbHRlci9TdGFuZGFyZC9SIDYvViA1L0xlbmd0aCAyNTYvUCAtMzkwMC9FbmNyeXB0TWV0YWRhdGEgdHJ1ZS9TdG1GL1N0ZENGL1N0ckYvU3RkQ0YvQ0Y8PC9TdGRDRjw8L0F1dGhFdmVudC9Eb2NPcGVuL0NGTS9BRVNWMy9MZW5ndGggMzI+Pj4+L088RkE4MzM3QjMyMTUyQjBGREU5OURFN0Y3RTQ2OEJDOTk2NDMwNjFCMDE5NzBBNzY0MTlGMzdDQjI0MTlEOEIyQjBFNzNGMTY1NjUzMTVENEE4NjAyRTJDQUYxOTQ5OThDPi9VPDE4NzQ0NTU3NjAxN0M4ODMwQ0I0N0Y0NTA4Q0JEQ0ZBQzk4MjVGMUJGNEJFNTc1QkU3OUI0MDE4OUI1Qzg1NDM4QkRCNzQ1RUJCMkI2MDFDRkI4OEFDQUUwMzFFMDY2Mz4vT0U8REVEQTg1MDVDMDJFODBEODg4MUQ0QzUwODYzNTc3NzA4MjgxMjMyN0M5MUZFRDRBMkJBRkUxNzQ5ODcyMkFBMz4vVUU8OTU4Njc4QUQyMTJDODM5OTlEOTE1REJBRUZBOTE1NDM4M0VCRURDMUIzNkRFMTgzRkU4MjFFMzVGNzQyQTcxNz4vUGVybXM8NDY0QjNEQTA2Q0M2MERDMzdEN0IxQzY3ODlDN0QxMUQ+Pj4+PgpzdGFydHhyZWYKNjQyCiUlRU9GCg=="

describe("openPdfText", () => {
  const open = (rotate?: number) =>
    openPdfText({ getData: async () => twoColumnPdf(rotate) })
  const documents: ReturnType<typeof open>[] = []
  afterAll(() => Promise.all(documents.map((document) => document.close())))

  const read = async (
    document: ReturnType<typeof open>,
    from: [number, number],
    to: [number, number]
  ) => {
    documents.push(document)
    const page = await document.page(1)
    const start = page.charAt(...from)!
    const end = page.charAt(...to)!
    const range = { start, count: end - start + 1 }
    return { text: await document.read(1, range), rects: page.rects(range) }
  }
  const y = (row: number) => (792 - 700 + row * 12 - 3) / 792

  it("selects lines of one column only, also beside a line that runs out of the other", async () => {
    const { text, rects } = await read(
      open(),
      [313 / 612, y(1)],
      [330 / 612, y(3)]
    )
    expect(text.split(/\r?\n/)).toEqual([
      "right 1 text of the second column",
      "right 2 text of the second column",
      expect.stringMatching(/^righ/),
    ])
    expect(rects).toHaveLength(3)
    for (const rect of rects) expect(rect.x).toBeGreaterThan(0.5)
  })

  it("finds nothing in blank areas", async () => {
    const document = open()
    documents.push(document)
    const page = await document.page(1)
    expect(page.charAt(0.5, 0.6)).toBeNull()
  })

  it("follows the page's own rotation", async () => {
    // 顺时针转 90 度后，原来的 (x, y) 显示在 (1 - y, x)
    const { text } = await read(
      open(90),
      [1 - y(1), 73 / 612],
      [1 - y(1), 90 / 612]
    )
    expect(text).toMatch(/^left/)
  })

  it("reads files that forbid copying, as pdf.js does", async () => {
    const document = openPdfText({
      getData: async () =>
        new Uint8Array(Buffer.from(COPY_FORBIDDEN_PDF, "base64")),
    })
    documents.push(document)
    const { charCount } = await document.page(1)
    expect(await document.read(1, { start: 0, count: charCount })).toContain(
      "not copied"
    )
  })

  it("opens again after it was released", async () => {
    const document = open()
    documents.push(document)
    const before = await document.page(1)
    await document.close()
    expect(document.loaded(1)).toBeUndefined()
    expect((await document.page(1)).charCount).toBe(before.charCount)
  })
})

describe("joinPdfLines", () => {
  it("joins wrapped lines and keeps paragraphs", () => {
    expect(
      joinPdfLines(
        "A paragraph that wraps over\nseveral lines of text\nand ends.\nThe next paragraph follows it"
      )
    ).toBe(
      "A paragraph that wraps over several lines of text and ends.\nThe next paragraph follows it"
    )
  })

  it("joins wrapped Chinese lines without a space", () => {
    expect(joinPdfLines("处理长文档时保持\n上下文连贯")).toBe(
      "处理长文档时保持上下文连贯"
    )
  })
})
