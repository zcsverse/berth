import { beforeEach, describe, expect, it, vi } from "vitest"

const detectMock = vi.hoisted(() => ({
  isRemoteBrowser: vi.fn(() => false),
}))

vi.mock("./detect", () => ({
  isRemoteBrowser: () => detectMock.isRemoteBrowser(),
}))

import {
  REMOTE_LITE_STORAGE_KEY,
  isRemoteLiteMode,
  setRemoteLiteMode,
  useRemoteLiteStore,
} from "./remote-lite"

describe("remote-lite", () => {
  beforeEach(() => {
    window.localStorage.clear()
    detectMock.isRemoteBrowser.mockReturnValue(false)
    useRemoteLiteStore.getState().syncFromStorage()
  })

  it("returns false on local desktop even when preference is enabled", () => {
    detectMock.isRemoteBrowser.mockReturnValue(false)
    setRemoteLiteMode(true)
    expect(isRemoteLiteMode()).toBe(false)
  })

  it("defaults to true in remote browser when no preference is stored", () => {
    detectMock.isRemoteBrowser.mockReturnValue(true)
    useRemoteLiteStore.getState().syncFromStorage()
    expect(isRemoteLiteMode()).toBe(true)
  })

  it("persists manual toggle between lite and full mode in remote browser", () => {
    detectMock.isRemoteBrowser.mockReturnValue(true)
    setRemoteLiteMode(false)
    expect(window.localStorage.getItem(REMOTE_LITE_STORAGE_KEY)).toBe("off")
    expect(isRemoteLiteMode()).toBe(false)

    setRemoteLiteMode(true)
    expect(window.localStorage.getItem(REMOTE_LITE_STORAGE_KEY)).toBe("on")
    expect(isRemoteLiteMode()).toBe(true)
  })
})
