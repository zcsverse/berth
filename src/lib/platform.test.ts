import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  isDesktop: vi.fn(() => true),
  isRemoteBrowser: vi.fn(() => false),
  tauriOpenUrl: vi.fn(async () => {}),
  openBrowserTab: vi.fn(() => "browser-tab-1"),
}))

vi.mock("./transport", () => ({
  isDesktop: mocks.isDesktop,
  getTransport: vi.fn(),
}))

vi.mock("./transport/detect", () => ({
  isRemoteBrowser: mocks.isRemoteBrowser,
}))

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: mocks.tauriOpenUrl,
  openPath: vi.fn(),
  revealItemsInDir: vi.fn(),
}))

vi.mock("@/components/browser/browser-actions", () => ({
  openBrowserTab: mocks.openBrowserTab,
}))

import { openUrl } from "./platform"

describe("openUrl", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isDesktop.mockReturnValue(true)
    mocks.isRemoteBrowser.mockReturnValue(false)
  })

  it("opens http(s) URLs in the built-in browser tab on local desktop", async () => {
    await openUrl("https://example.com/docs")
    expect(mocks.openBrowserTab).toHaveBeenCalledWith(
      "https://example.com/docs"
    )
    expect(mocks.tauriOpenUrl).not.toHaveBeenCalled()
  })

  it("uses system browser when external option is set", async () => {
    await openUrl("https://example.com/docs", { external: true })
    expect(mocks.openBrowserTab).not.toHaveBeenCalled()
    expect(mocks.tauriOpenUrl).toHaveBeenCalledWith("https://example.com/docs")
  })

  it("uses system handler for non-http protocols like mailto", async () => {
    await openUrl("mailto:hi@example.com")
    expect(mocks.openBrowserTab).not.toHaveBeenCalled()
    expect(mocks.tauriOpenUrl).toHaveBeenCalledWith("mailto:hi@example.com")
  })

  it("falls back to external opener in remote browser sessions", async () => {
    mocks.isRemoteBrowser.mockReturnValue(true)
    await openUrl("https://example.com/docs")
    expect(mocks.openBrowserTab).not.toHaveBeenCalled()
    expect(mocks.tauriOpenUrl).toHaveBeenCalledWith("https://example.com/docs")
  })
})
