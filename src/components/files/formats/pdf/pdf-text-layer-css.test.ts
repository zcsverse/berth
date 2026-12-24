import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const component = readFileSync(
  resolve(process.cwd(), "src/components/files/formats/pdf/pdf-preview.tsx"),
  "utf8"
)
const css = readFileSync(
  resolve(process.cwd(), "src/components/files/formats/pdf/pdf-text-layer.css"),
  "utf8"
)

describe("PDF.js viewer style ownership", () => {
  it("loads the official viewer geometry contract", () => {
    expect(component).toContain('import "pdfjs-dist/web/pdf_viewer.css"')
  })

  it("keeps Berth CSS limited to the surrounding surface", () => {
    expect(css).toContain(".pdf-viewer-container")
    expect(css).not.toContain("--total-scale-factor")
    expect(css).not.toMatch(/\.textLayer\s*\{/)
    // 选区交给 pdf.js 自带的按页绘制，不能被关掉
    expect(component).not.toContain("enableSelectionRendering: false")
  })

  // patches/pdfjs-dist@6.1.200.patch 回移上游 38615bf6 / ea43bb43 / 1a30040c。
  // 缺了它，关掉一个 PDF 会让其余 PDF 的选区监听失效，链接点不动。升级到含这三处的版本后一并删。
  it("ships the upstream text selection fixes", () => {
    const viewer = readFileSync(
      resolve(
        process.cwd(),
        "node_modules/pdfjs-dist/legacy/web/pdf_viewer.mjs"
      ),
      "utf8"
    )
    expect(viewer).not.toContain("globalAbortSignal")
    expect(viewer).toContain("isFirefoxOrModernChromium")
    expect(viewer).toContain("range.collapsed && !isPointerDown")
  })
})
