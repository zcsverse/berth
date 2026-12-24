import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const read = (path: string) =>
  readFileSync(resolve(process.cwd(), path), "utf8")

describe("editor selection style", () => {
  it("uses the shared selection token instead of its own color", () => {
    const extensions = read("src/lib/editor/extensions.ts")
    expect(extensions).toContain('{ backgroundColor: "var(--selection)" }')
    expect(extensions).not.toContain("var(--primary) 30%")
  })

  it("only references theme tokens that exist", () => {
    const css = read("src/app/globals.css")
    const tokens = read("src/lib/editor/extensions.ts").matchAll(
      /var\((--[\w-]+)\)/g
    )
    for (const [, token] of tokens) expect(css).toContain(`${token}:`)
  })

  it("paints a single selection layer in markdown", () => {
    expect(read("src/app/globals.css")).toMatch(
      /\.atomic-cm-editor \.cm-selectionLayer \{\s*display: none;/
    )
  })
})
