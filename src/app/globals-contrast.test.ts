import { readFileSync } from "node:fs"
import { expect, it } from "vitest"

/** `oklch(L C H)` 的相对亮度。 */
function luminance(css: string, name: string): number {
  const value = css.match(
    new RegExp(`--${name}: oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`)
  )
  if (!value) throw new Error(`--${name} not found`)
  const [L, C, H] = value.slice(1).map(Number)
  const a = C * Math.cos((H * Math.PI) / 180)
  const b = C * Math.sin((H * Math.PI) / 180)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const clamp = (x: number) => Math.min(1, Math.max(0, x))
  return (
    0.2126 * clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s) +
    0.7152 * clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s) +
    0.0722 * clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
  )
}

it.each([
  ["primary-foreground", "primary"],
  ["warning", "card"],
  ["info", "card"],
  ["destructive", "card"],
])("浅色主题 %s 与 %s 的对比度不低于 4.5", (text, background) => {
  const css = readFileSync("src/app/globals.css", "utf8")
  const [hi, lo] = [luminance(css, text), luminance(css, background)].sort(
    (x, y) => y - x
  )
  expect((hi + 0.05) / (lo + 0.05)).toBeGreaterThanOrEqual(4.5)
})
