import { afterEach, describe, expect, it } from "vitest"
import {
  assertBackendHostEnvironment,
  detectEnvironment,
  getRemoteBrowserBridge,
  hasBackendHost,
  hasNativeShell,
  isElectronDesktop,
  isRemoteBrowser,
} from "./detect"

describe("detectEnvironment", () => {
  const originalWindow = globalThis.window

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    })
  })

  it("returns remote when window.__BERTH_REMOTE__ bridge is present", () => {
    const remoteBridge = {
      isRemote: true as const,
      invoke: async () => null,
      subscribe: () => () => {},
      registerTerminalChannel: () => ({
        channelId: 1,
        ref: "__CHANNEL__:1",
        dispose: () => {},
      }),
      deliverTerminalChannel: () => {},
      isTerminalChannelAlive: () => false,
    }
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { __BERTH_REMOTE__: remoteBridge },
    })
    expect(detectEnvironment()).toBe("remote")
    expect(isRemoteBrowser()).toBe(true)
    expect(hasBackendHost()).toBe(true)
    expect(hasNativeShell()).toBe(false)
    expect(isElectronDesktop()).toBe(false)
    expect(getRemoteBrowserBridge()).toBe(remoteBridge)
    expect(() => assertBackendHostEnvironment()).not.toThrow()
  })

  it("returns electron when window.berthDesktop is present", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        berthDesktop: {
          isDesktop: true,
          hostBaseUrl: "http://127.0.0.1:41234",
          reloadWindow: async () => {},
          getVersion: async () => "0.43.0",
          exit: async () => {},
        },
      },
    })
    expect(detectEnvironment()).toBe("electron")
    expect(isRemoteBrowser()).toBe(false)
    expect(hasBackendHost()).toBe(true)
    expect(hasNativeShell()).toBe(true)
    expect(isElectronDesktop()).toBe(true)
    expect(() => assertBackendHostEnvironment()).not.toThrow()
  })

  it("ignores legacy __TAURI_INTERNALS__ and returns unsupported without Electron or remote bridge", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { __TAURI_INTERNALS__: {} },
    })
    expect(detectEnvironment()).toBe("unsupported")
    expect(hasBackendHost()).toBe(false)
    expect(hasNativeShell()).toBe(false)
    expect(isElectronDesktop()).toBe(false)
    expect(() => assertBackendHostEnvironment()).toThrow(/desktop app runtime/i)
  })

  it("prefers remote over electron when both bridges exist", () => {
    const remoteBridge = {
      isRemote: true as const,
      invoke: async () => null,
      subscribe: () => () => {},
      registerTerminalChannel: () => ({
        channelId: 1,
        ref: "__CHANNEL__:1",
        dispose: () => {},
      }),
      deliverTerminalChannel: () => {},
      isTerminalChannelAlive: () => false,
    }
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        __BERTH_REMOTE__: remoteBridge,
        berthDesktop: {
          isDesktop: true,
          hostBaseUrl: "http://127.0.0.1:41234",
          reloadWindow: async () => {},
          getVersion: async () => "0.43.0",
          exit: async () => {},
        },
      },
    })
    expect(detectEnvironment()).toBe("remote")
    expect(hasBackendHost()).toBe(true)
    expect(hasNativeShell()).toBe(false)
    expect(isElectronDesktop()).toBe(false)
  })

  it("returns unsupported outside Electron and remote browser without throwing", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    })
    expect(detectEnvironment()).toBe("unsupported")
    expect(hasBackendHost()).toBe(false)
    expect(hasNativeShell()).toBe(false)
    expect(isElectronDesktop()).toBe(false)
    expect(() => assertBackendHostEnvironment()).toThrow(/desktop app runtime/i)
  })
})
