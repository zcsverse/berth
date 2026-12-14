import { afterEach, describe, expect, it } from "vitest"
import {
  assertTauriEnvironment,
  detectEnvironment,
  isElectronDesktop,
} from "./detect"

describe("detectEnvironment", () => {
  const originalWindow = globalThis.window

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    })
  })

  it("returns tauri when __TAURI_INTERNALS__ is present", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { __TAURI_INTERNALS__: {} },
    })
    expect(detectEnvironment()).toBe("tauri")
    expect(isElectronDesktop()).toBe(false)
    expect(() => assertTauriEnvironment()).not.toThrow()
  })

  it("returns electron when window.berthDesktop is present without __TAURI_INTERNALS__", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        berthDesktop: {
          isDesktop: true,
          hostBaseUrl: "http://127.0.0.1:41234",
          reloadWindow: async () => {},
          getVersion: async () => "0.42.4",
          exit: async () => {},
        },
      },
    })
    expect(detectEnvironment()).toBe("electron")
    expect(isElectronDesktop()).toBe(true)
    expect(() => assertTauriEnvironment()).not.toThrow()
  })

  it("prefers tauri when both __TAURI_INTERNALS__ and berthDesktop exist", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        __TAURI_INTERNALS__: {},
        berthDesktop: {
          isDesktop: true,
          hostBaseUrl: "http://127.0.0.1:41234",
          reloadWindow: async () => {},
          getVersion: async () => "0.42.4",
          exit: async () => {},
        },
      },
    })
    expect(detectEnvironment()).toBe("tauri")
    expect(isElectronDesktop()).toBe(false)
  })

  it("returns unsupported outside Tauri and Electron without throwing", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    })
    expect(detectEnvironment()).toBe("unsupported")
    expect(isElectronDesktop()).toBe(false)
    expect(() => assertTauriEnvironment()).toThrow(/desktop app runtime/i)
  })
})
