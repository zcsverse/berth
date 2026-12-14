import { afterEach, describe, expect, it, vi } from "vitest"
import type { BerthDesktopBridge, FileDropEventPayload } from "./platform"
import {
  emitAppEvent,
  exitApp,
  getDesktopWindow,
  getElectronBridge,
  isBuiltinBrowserAvailable,
  isDesktopApp,
  isElectronApp,
  isTauriApp,
  resetBuiltinBrowserAvailabilityCache,
  subscribeDesktopFileDrop,
  subscribeLocalAppEvent,
} from "./platform"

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
    relaunch: vi.fn(async () => {}),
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
      restart: vi.fn(async () => {}),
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

  it("identifies Electron, Tauri and web environments consistently", () => {
    const bridge = createMockBridge()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { berthDesktop: bridge },
    })
    expect(isElectronApp()).toBe(true)
    expect(isTauriApp()).toBe(false)
    expect(isDesktopApp()).toBe(true)
    expect(getElectronBridge()).toBe(bridge)

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { __TAURI_INTERNALS__: {} },
    })
    expect(isElectronApp()).toBe(false)
    expect(isTauriApp()).toBe(true)
    expect(isDesktopApp()).toBe(true)
    expect(getElectronBridge()).toBeNull()

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    })
    expect(isElectronApp()).toBe(false)
    expect(isTauriApp()).toBe(false)
    expect(isDesktopApp()).toBe(false)
  })

  it("wraps Electron window controls via DesktopWindowHandle", async () => {
    let stateCb:
      | ((s: {
          maximized?: boolean
          focused?: boolean
          visible?: boolean
        }) => void)
      | null = null
    const offState = vi.fn()
    const bridge = createMockBridge()
    bridge.window!.onStateChange = vi.fn((cb) => {
      stateCb = cb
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

    const win = await getDesktopWindow()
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
    stateCb?.({ maximized: true })
    expect(onResize).toHaveBeenCalledTimes(1)
    unsub()
    expect(offState).toHaveBeenCalledTimes(1)
  })

  it("delegates exitApp and subscribeDesktopFileDrop to Electron bridge", async () => {
    let dropHandler: ((payload: FileDropEventPayload) => void) | null = null
    const offDrop = vi.fn()
    const bridge = createMockBridge()
    bridge.fileDrag!.onFileDrop = vi.fn((cb) => {
      dropHandler = cb
      return offDrop
    })
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { berthDesktop: bridge },
    })

    await exitApp(0)
    expect(bridge.exit).toHaveBeenCalledWith(0)

    const received: FileDropEventPayload[] = []
    const unsub = subscribeDesktopFileDrop((payload) => received.push(payload))
    dropHandler?.({
      type: "drop",
      paths: ["/tmp/demo.txt"],
      position: { x: 10, y: 20 },
    })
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

  it("returns safe no-ops and null outside Electron", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    })

    expect(await getDesktopWindow()).toBeNull()
    await expect(exitApp(0)).resolves.toBeUndefined()
    const unsub = subscribeDesktopFileDrop(() => {})
    expect(() => unsub()).not.toThrow()
  })
})
