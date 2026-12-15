import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetBuiltinBrowserAvailabilityCache } from "./desktop/platform"

const mocks = vi.hoisted(() => ({
  isDesktop: vi.fn(() => true),
  isRemoteBrowser: vi.fn(() => false),
  openBrowserTab: vi.fn(() => "browser-tab-1"),
}))

vi.mock("./transport", () => ({
  isDesktop: mocks.isDesktop,
  // 与 detect.ts 的定义一致：有宿主后端且不是远程浏览器
  isLocalDesktop: () => mocks.isDesktop() && !mocks.isRemoteBrowser(),
  getTransport: vi.fn(),
}))

vi.mock("./transport/detect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transport/detect")>()
  return {
    ...actual,
    isRemoteBrowser: mocks.isRemoteBrowser,
  }
})

vi.mock("@/components/browser/browser-actions", () => ({
  openBrowserTab: mocks.openBrowserTab,
}))

import {
  confirmDialog,
  openFileDialog,
  openPath,
  openUrl,
  revealItemInDir,
  saveFileDialog,
} from "./platform"

function createElectronBridge(browserAvailable = true) {
  return {
    isDesktop: true as const,
    hostBaseUrl: "http://127.0.0.1:45678",
    reloadWindow: vi.fn(async () => {}),
    getVersion: vi.fn(async () => "0.43.0"),
    exit: vi.fn(async () => {}),
    opener: {
      openUrl: vi.fn(async () => {}),
      openPath: vi.fn(async () => {}),
      revealItemInDir: vi.fn(async () => {}),
      openLogsDir: vi.fn(async () => {}),
    },
    dialog: {
      open: vi.fn(async () => "/tmp/picked"),
      save: vi.fn(async () => "/tmp/saved.txt"),
      confirm: vi.fn(async () => true),
    },
    browser: {
      isAvailable: vi.fn(async () => browserAvailable),
      action: vi.fn(async () => null),
      onEvent: vi.fn(() => () => {}),
    },
  }
}

describe("openUrl & platform desktop routing", () => {
  const originalWindow = globalThis.window
  let electronBridge: ReturnType<typeof createElectronBridge>
  let windowOpen: ReturnType<typeof vi.fn>
  let windowConfirm: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    resetBuiltinBrowserAvailabilityCache()
    mocks.isDesktop.mockReturnValue(true)
    mocks.isRemoteBrowser.mockReturnValue(false)
    electronBridge = createElectronBridge(true)
    windowOpen = vi.fn()
    windowConfirm = vi.fn(() => false)
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        berthDesktop: electronBridge,
        open: windowOpen,
        confirm: windowConfirm,
      },
    })
  })

  afterEach(() => {
    resetBuiltinBrowserAvailabilityCache()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    })
  })

  it("opens http(s) URLs in the built-in browser tab on local desktop", async () => {
    await openUrl("https://example.com/docs")
    expect(mocks.openBrowserTab).toHaveBeenCalledWith(
      "https://example.com/docs"
    )
    expect(electronBridge.opener.openUrl).not.toHaveBeenCalled()
  })

  it("uses system browser when external option is set", async () => {
    await openUrl("https://example.com/docs", { external: true })
    expect(mocks.openBrowserTab).not.toHaveBeenCalled()
    expect(electronBridge.opener.openUrl).toHaveBeenCalledWith(
      "https://example.com/docs"
    )
  })

  it("uses system handler for non-http protocols like mailto", async () => {
    await openUrl("mailto:hi@example.com")
    expect(mocks.openBrowserTab).not.toHaveBeenCalled()
    expect(electronBridge.opener.openUrl).toHaveBeenCalledWith(
      "mailto:hi@example.com"
    )
  })

  it("falls back to window.open and safe null/confirm fallbacks outside Electron", async () => {
    mocks.isRemoteBrowser.mockReturnValue(true)
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { open: windowOpen, confirm: windowConfirm },
    })

    await openUrl("https://example.com/docs")
    expect(mocks.openBrowserTab).not.toHaveBeenCalled()
    expect(windowOpen).toHaveBeenCalledWith(
      "https://example.com/docs",
      "_blank"
    )

    await expect(openPath("/tmp/a.txt")).resolves.toBeUndefined()
    await expect(revealItemInDir("/tmp/a.txt")).resolves.toBeUndefined()
    expect(await openFileDialog({ directory: true })).toBeNull()
    expect(await saveFileDialog({ title: "Save" })).toBeNull()
    expect(await confirmDialog("Sure?")).toBe(false)
    expect(windowConfirm).toHaveBeenCalledWith("Sure?")
  })

  it("routes opener and dialogs via window.berthDesktop in Electron and falls back openUrl when browser is unavailable", async () => {
    const bridgeNoBrowser = createElectronBridge(false)
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { berthDesktop: bridgeNoBrowser },
    })

    // Q1 决策：Electron 内置浏览器不可用时，openUrl 自动退回系统浏览器
    await openUrl("https://example.com/docs")
    expect(mocks.openBrowserTab).not.toHaveBeenCalled()
    expect(bridgeNoBrowser.opener.openUrl).toHaveBeenCalledWith(
      "https://example.com/docs"
    )

    await openPath("/tmp/a.txt")
    expect(bridgeNoBrowser.opener.openPath).toHaveBeenCalledWith("/tmp/a.txt")

    await revealItemInDir("/tmp/a.txt")
    expect(bridgeNoBrowser.opener.revealItemInDir).toHaveBeenCalledWith(
      "/tmp/a.txt"
    )

    expect(await openFileDialog({ directory: true })).toBe("/tmp/picked")
    expect(await saveFileDialog({ title: "Save" })).toBe("/tmp/saved.txt")
    expect(await confirmDialog("Sure?")).toBe(true)
  })
})
