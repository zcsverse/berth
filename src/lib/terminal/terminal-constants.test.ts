import { describe, expect, it } from "vitest"

import { TERMINAL_URL_REGEX } from "./terminal-constants"

const match = (text: string) => text.match(TERMINAL_URL_REGEX)?.[0]

describe("TERMINAL_URL_REGEX", () => {
  it("stops at full-width punctuation", () => {
    expect(match("打开 https://a.b.com:7421/workspace，登录一次就能用。")).toBe(
      "https://a.b.com:7421/workspace"
    )
    expect(match("见（https://a.b/x）")).toBe("https://a.b/x")
  })

  it("keeps the default trailing-punctuation rules", () => {
    expect(match("see https://a.b/x?y=1.")).toBe("https://a.b/x?y=1")
    expect(match("http://[::1]:80/p")).toBe("http://[::1]:80/p")
  })
})
