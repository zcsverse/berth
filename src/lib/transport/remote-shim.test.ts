import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"

const source = readFileSync(
  "src-tauri/core/berth-core/src/remote/shim.js",
  "utf8"
)

const reload = vi.fn()

function fail(message: string) {
  window.dispatchEvent(new ErrorEvent("error", { error: new Error(message) }))
}

describe("remote shim stale-chunk reload", () => {
  // shim 每页只装一次（装过就直接返回），整个文件共用
  new Function("createRemoteSession", "location", source)(
    () => ({ log: vi.fn(), setEvents: vi.fn(), call: vi.fn() }),
    { pathname: "/workspace", search: "", protocol: "https:", reload }
  )

  beforeEach(() => {
    reload.mockClear()
    sessionStorage.clear()
  })

  it("reloads once when a code chunk fails to load", () => {
    fail("Failed to load chunk /_next/static/chunks/a.js")
    fail("Failed to load chunk /_next/static/chunks/a.js")
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("does not reload over unsaved edits", () => {
    const unsaved = (event: Event) => event.preventDefault()
    window.addEventListener("beforeunload", unsaved)
    fail("Failed to load chunk /_next/static/chunks/a.js")
    expect(reload).not.toHaveBeenCalled()

    window.removeEventListener("beforeunload", unsaved)
    fail("Failed to load chunk /_next/static/chunks/a.js")
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("leaves other errors alone", () => {
    fail("boom")
    expect(reload).not.toHaveBeenCalled()
  })
})
