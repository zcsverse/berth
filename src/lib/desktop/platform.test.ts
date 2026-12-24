import { afterEach, describe, expect, it, vi } from "vitest"
import type { BerthDesktopBridge, FileDropEventPayload } from "./platform"
import {
  emitAppEvent,
  getCurrentWindow,
  getElectronBridge,
  isBuiltinBrowserAvailable,
  resetBuiltinBrowserAvailabilityCache,
  subscribeDesktopFileDrop,
  subscribeLocalAppEvent,
} from "./platform"
import { isDesktop, isLocalDesktop } from "../transport/detect"

function createMockBridge(
  overrides: Partial<BerthDesktopBridge> = {}
): BerthDesktopBridge {
  return {
    isDesktop: true,
    hostBaseUrl: "http://127.0.0.1:45678",
    platform: "linux",
    reloadWindow: vi.fn(async () => {}),
    getVersion: vi.fn(async () => "0.43.0"),
    exit: vi.fn(async () => {}),
    relaunch: vi.fn(async () => true),
    onPowerEvent: vi.fn(() => () => {}),
    window: {
      show: vi.fn(async () => {}),
      hide: vi.fn(async () => {}),
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => true),
      isMaximized: vi.fn(async () => false),
      isVisible: vi.fn(async () => true),
      isFocused: vi.fn(async () => true),
      setTitle: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      startResizeDragging: vi.fn(async () => {}),
      setAlwaysOnTop: vi.fn(async () => {}),
      setTrafficLightPosition: vi.fn(async () => {}),
      setThemeSource: vi.fn(async () => {}),
      setTrayLocale: vi.fn(async () => {}),
      onStateChange: vi.fn(() => () => {}),
    },
    opener: {
      openUrl: vi.fn(async () => {}),
      openPath: vi.fn(async () => {}),
      revealItemInDir: vi.fn(async () => {}),
      openLogsDir: vi.fn(async () => {}),
    },
    dialog: {
      open: vi.fn(async () => null),
      save: vi.fn(async () => null),
      confirm: vi.fn(async () => true),
    },
    fileDrag: {
      startDrag: vi.fn(async () => {}),
      onFileDrop: vi.fn(() => () => {}),
    },
    fileClipboard: {
      readFiles: vi.fn(async () => []),
      writeFiles: vi.fn(async () => {}),
    },
    notification: {
      send: vi.fn(async () => {}),
    },
    update: {
      getState: vi.fn(async () => ({ status: "idle" as const })),
      check: vi.fn(async () => ({ status: "idle" as const })),
      perform: vi.fn(async () => {}),
      restart: vi.fn(async () => true),
    },
    browser: {
      isAvailable: vi.fn(async () => false),
      action: vi.fn(async () => null),
      onEvent: vi.fn(() => () => {}),
    },
    ...overrides,
  }
}

describe("DesktopPlatform (src/lib/desktop/platform.ts)", () => {
  const originalWindow = globalThis.window

  afterEach(() => {
    resetBuiltinBrowserAvailabilityCache()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    })
  })

  it("identifies Electron, remote browser and unsupported environments consistently", () => {
    const bridge = createMockBridge()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { berthDesktop: bridge },
    })
    expect(isDesktop()).toBe(true)
    expect(isLocalDesktop()).toBe(true)
    expect(getElectronBridge()).toBe(bridge)

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        __BERTH_REMOTE__: {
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
        },
      },
    })
    expect(isDesktop()).toBe(true)
    expect(isLocalDesktop()).toBe(false)
    expect(getElectronBridge()).toBeNull()

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    })
    expect(isDesktop()).toBe(false)
    expect(isLocalDesktop()).toBe(false)
  })

  it("wraps Electron window controls via DesktopWindowHandle", async () => {
    const stateHandlers: Array<
      (s: { maximized?: boolean; focused?: boolean; visible?: boolean }) => void
    > = []
    const offState = vi.fn()
    const bridge = createMockBridge()
    bridge.window.onStateChange = vi.fn((cb) => {
      stateHandlers.push(cb)
      return offState
    })

    const listeners = new Map<string, Set<EventListener>>()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        berthDesktop: bridge,
        addEventListener: (type: string, fn: EventListener) => {
          const set = listeners.get(type) ?? new Set()
          set.add(fn)
          listeners.set(type, set)
        },
        removeEventListener: (type: string, fn: EventListener) => {
          listeners.get(type)?.delete(fn)
        },
      },
    })

    const win = await getCurrentWindow()
    expect(win).not.toBeNull()
    expect(win?.label).toBe("main")

    await win?.minimize()
    await win?.toggleMaximize()
    await win?.setTitle("Berth")
    await win?.startResizeDragging("SouthEast")
    expect(bridge.window?.minimize).toHaveBeenCalledTimes(1)
    expect(bridge.window?.toggleMaximize).toHaveBeenCalledTimes(1)
    expect(bridge.window?.setTitle).toHaveBeenCalledWith("Berth")
    expect(bridge.window?.startResizeDragging).toHaveBeenCalledWith("SouthEast")

    const onResize = vi.fn()
    const unsub = await win!.onResized(onResize)
    stateHandlers.forEach((cb) => cb({ maximized: true }))
    expect(onResize).toHaveBeenCalledTimes(1)
    unsub()
    expect(offState).toHaveBeenCalledTimes(1)
  })

  it("delegates subscribeDesktopFileDrop to Electron bridge", async () => {
    const dropHandlers: Array<(payload: FileDropEventPayload) => void> = []
    const offDrop = vi.fn()
    const bridge = createMockBridge()
    bridge.fileDrag.onFileDrop = vi.fn((cb) => {
      dropHandlers.push(cb)
      return offDrop
    })
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { berthDesktop: bridge },
    })

    const received: FileDropEventPayload[] = []
    const unsub = subscribeDesktopFileDrop((payload) => received.push(payload))
    dropHandlers.forEach((cb) =>
      cb({
        type: "drop",
        paths: ["/tmp/demo.txt"],
        position: { x: 10, y: 20 },
      })
    )
    expect(received).toEqual([
      { type: "drop", paths: ["/tmp/demo.txt"], position: { x: 10, y: 20 } },
    ])
    unsub()
    expect(offDrop).toHaveBeenCalledTimes(1)
  })

  it("broadcasts and receives local app events without Tauri emit", async () => {
    const target = new EventTarget()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: Object.assign(target, { berthDesktop: createMockBridge() }),
    })

    const received: unknown[] = []
    const unsub = subscribeLocalAppEvent((detail) => received.push(detail))
    await emitAppEvent("folder://git-branch-changed", { folder_id: 42 })
    expect(received).toEqual([
      { event: "folder://git-branch-changed", payload: { folder_id: 42 } },
    ])
    unsub()
  })

  it("checks builtin browser availability via bridge.browser.isAvailable", async () => {
    const bridgeUnavailable = createMockBridge({
      browser: {
        isAvailable: vi.fn(async () => false),
        action: vi.fn(async () => null),
        onEvent: vi.fn(() => () => {}),
      },
    })
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { berthDesktop: bridgeUnavailable },
    })
    expect(await isBuiltinBrowserAvailable()).toBe(false)
    // 命中缓存不再重复调用
    expect(await isBuiltinBrowserAvailable()).toBe(false)
    expect(bridgeUnavailable.browser?.isAvailable).toHaveBeenCalledTimes(1)

    const bridgeAvailable = createMockBridge({
      browser: {
        isAvailable: vi.fn(async () => true),
        action: vi.fn(async () => null),
        onEvent: vi.fn(() => () => {}),
      },
    })
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { berthDesktop: bridgeAvailable },
    })
    expect(await isBuiltinBrowserAvailable()).toBe(true)
  })

  it("远程网页端：宿主的桌面应用在运行才可用，无头宿主不可用", async () => {
    const remote = (
      invoke: () => Promise<unknown>,
      extra: Record<string, unknown> = {}
    ) =>
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: { __BERTH_REMOTE__: { isRemote: true, invoke }, ...extra },
      })
    const ok = vi.fn(async () => ({ tabs: [] }))
    remote(ok)
    expect(await isBuiltinBrowserAvailable()).toBe(true)
    remote(async () => {
      throw new Error("UNAVAILABLE")
    })
    expect(await isBuiltinBrowserAvailable()).toBe(false)
    ok.mockClear()
    remote(ok, { __BERTH_HOST_HEADLESS__: true })
    expect(await isBuiltinBrowserAvailable()).toBe(false)
    expect(ok).not.toHaveBeenCalled()
  })

  it("returns safe no-ops and null outside Electron", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    })

    expect(await getCurrentWindow()).toBeNull()
    const unsub = subscribeDesktopFileDrop(() => {})
    expect(() => unsub()).not.toThrow()
  })
})
