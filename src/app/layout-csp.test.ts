import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { appCsp } from "./layout-csp"

const layoutSource = readFileSync(
  resolve(process.cwd(), "src/app/layout.tsx"),
  "utf8"
)

const directive = (csp: string, name: string) =>
  csp
    .split("; ")
    .find((d) => d.startsWith(`${name} `))
    ?.split(" ")
    .slice(1) ?? []

describe("app CSP configuration", () => {
  it("emits the CSP meta tag unconditionally in RootLayout", () => {
    expect(layoutSource).toContain(
      '<meta httpEquiv="Content-Security-Policy" content={APP_CSP} />'
    )
    expect(layoutSource).not.toMatch(/NODE_ENV === "production" && \(/)
  })

  it("production policy allows WASM but not eval, with inline and remote WebSocket support", () => {
    const prod = appCsp(false)
    const scriptSrc = directive(prod, "script-src")
    expect(scriptSrc).toContain("'wasm-unsafe-eval'")
    expect(scriptSrc).toContain("'unsafe-inline'")
    expect(scriptSrc).toContain("blob:")
    expect(scriptSrc).not.toContain("'unsafe-eval'")
    expect(directive(prod, "style-src")).toContain("'unsafe-inline'")
    expect(directive(prod, "media-src")).toEqual(
      expect.arrayContaining(["'self'", "data:", "blob:"])
    )
    expect(directive(prod, "connect-src")).toEqual(
      expect.arrayContaining(["ws:", "wss:"])
    )
    expect(prod).not.toMatch(/'(sha256|sha384|sha512|nonce)-/)
  })

  it("dev policy differs from production only by 'unsafe-eval' in script-src", () => {
    const prod = appCsp(false)
    const dev = appCsp(true)
    expect(directive(dev, "script-src")).toContain("'unsafe-eval'")
    const strip = (csp: string) => csp.replace(" 'unsafe-eval'", "")
    expect(strip(dev)).toBe(prod)
  })
})
