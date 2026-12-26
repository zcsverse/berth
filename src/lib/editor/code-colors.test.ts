import { readFileSync } from "node:fs"
import { expect, it } from "vitest"

const luminance = (rgb: number[]) => {
  const [r, g, b] = rgb.map((value) => {
    const c = value / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

it("浅色主题给编辑器库的每个代码颜色都配了看得清的值", () => {
  const theme = readFileSync(
    "node_modules/@atomic-editor/editor/dist/atomic-theme.js",
    "utf8"
  )
  const used = new Set(theme.match(/--atomic-editor-hl-[a-z]+/g))
  expect(used.size).toBeGreaterThan(0)

  const css = readFileSync("src/app/globals.css", "utf8")
  const light =
    css.match(/:root:not\(\.dark\) \.atomic-cm-editor \{([^}]*)\}/)?.[1] ?? ""
  // 代码底色：--md-code-bg（15% 的 135 131 120）叠在浅色 --background（约 250 246 240）上
  const background = luminance([233, 229, 222])
  for (const name of used) {
    const hex = light.match(new RegExp(`${name}: #([0-9a-f]{6});`))?.[1]
    expect(hex, name).toBeDefined()
    const rgb = [0, 2, 4].map((i) => parseInt(hex!.slice(i, i + 2), 16))
    const contrast = (background + 0.05) / (luminance(rgb) + 0.05)
    expect(contrast, name).toBeGreaterThanOrEqual(4.5)
  }
})
