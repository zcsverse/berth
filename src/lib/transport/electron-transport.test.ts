import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BerthDesktopBridge } from "./detect"
import {
  emitAppEvent,
  HOST_EVENTS_LOST_EVENT,
  HOST_REPLACED_EVENT,
  subscribeLocalAppEvent,
} from "@/lib/desktop/platform"

const mockSession = {
  call: vi.fn(),
  setEvents: vi.fn(),
  log: vi.fn(),
  wake: vi.fn(),
  reconnect: vi.fn(),
  open: true,
  dispose: vi.fn(),
}

let capturedOptions: {
  base: () => string | Promise<string>
  eventsMuxOrigin?: () => string
  deliver: (
    channel: number,
    packet: { index: number; message: ArrayBuffer }
  ) => void
  alive: (channel: number) => boolean
  onEvent: (name: string, payload: unknown) => void
  onReset: () => void
  notice: (text: string) => void
} | null = null

vi.mock("./remote-line", () => ({
  createRemoteSession: vi.fn((options) => {
    capturedOptions = options
    return mockSession
  }),
}))

import {
  ElectronTransport,
  deliverElectronTerminalChannel,
  isElectronTerminalChannelAlive,
  isTerminalChannelCapable,
  hostRequestBase,
} from "./electron-transport"

function createFullBridge(): BerthDesktopBridge & {
  _emitBrowserEvent?: (event: string, payload: unknown) => void
  _emitHostChanged?: (payload: {
    hostBaseUrl: string
    pluginToken: string
  }) => void
} {
  let browserEventHandler: ((event: string, payload: unknown) => void) | null =
    null
  let hostChangedHandler:
    | ((payload: { hostBaseUrl: string; pluginToken: string }) => void)
    | null = null
  let currentHostBaseUrl = "http://127.0.0.1:45678"
  let currentPluginToken = "plugin-tok-1"
  return {
    isDesktop: true,
    hostBaseUrl: "http://127.0.0.1:45678",
    pluginToken: "plugin-tok-1",
    platform: "darwin",
    reloadWindow: vi.fn(async () => {}),
    getVersion: vi.fn(async () => "0.42.4"),
    exit: vi.fn(async () => {}),
    relaunch: vi.fn(async () => true),
    onPowerEvent: vi.fn(() => () => {}),
    getHostBaseUrl: () => currentHostBaseUrl,
    getPluginToken: () => currentPluginToken,
    onHostChanged: vi.fn((handler) => {
      hostChangedHandler = handler
      return () => {
        hostChangedHandler = null
      }
    }),
    _emitHostChanged: (payload) => {
      currentHostBaseUrl = payload.hostBaseUrl
      currentPluginToken = payload.pluginToken
      hostChangedHandler?.(payload)
    },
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
      readFiles: vi.fn(async () => ["/tmp/a.txt", "/tmp/dir/"]),
      writeFiles: vi.fn(async () => {}),
    },
    notification: {
      send: vi.fn(async () => {}),
    },
    update: {
      getState: vi.fn(async () => ({
        status: "downloaded" as const,
        version: "0.43.0",
      })),
      check: vi.fn(async () => ({
        status: "available" as const,
        version: "0.43.0",
      })),
      perform: vi.fn(async () => {}),
      restart: vi.fn(async () => true),
    },
    browser: {
      isAvailable: vi.fn(async () => true),
      action: vi.fn(async () => ({ tabs: [] })),
      onEvent: vi.fn((cb) => {
        browserEventHandler = cb
        return () => {
          browserEventHandler = null
        }
      }),
    },
    _emitBrowserEvent: (event: string, payload: unknown) => {
      browserEventHandler?.(event, payload)
    },
  }
}

describe("ElectronTransport", () => {
  const originalWindow = globalThis.window
  let bridge: ReturnType<typeof createFullBridge>

  beforeEach(() => {
    vi.clearAllMocks()
    capturedOptions = null
    bridge = createFullBridge()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: Object.assign(new EventTarget(), { berthDesktop: bridge }),
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    })
  })

  it("connects createRemoteSession to bridge.hostBaseUrl and delegates call/callRaw", async () => {
    mockSession.call.mockResolvedValueOnce({ projects: [] })
    const transport = new ElectronTransport(bridge)

    expect(transport.isDesktop()).toBe(true)
    expect(isTerminalChannelCapable(transport)).toBe(true)
    expect(capturedOptions?.base()).toBe("http://127.0.0.1:45678")

    const res = await transport.call("list_projects", { limit: 10 })
    expect(res).toEqual({ projects: [] })
    expect(mockSession.call).toHaveBeenCalledWith(
      "list_projects",
      { limit: 10 },
      undefined,
      undefined,
      undefined
    )

    const bytes = new Uint8Array([1, 2, 3])
    mockSession.call.mockResolvedValueOnce(null)
    await transport.callRaw("terminal_write_attached_raw", bytes, {
      "x-berth-terminal-id": "t1",
    })
    expect(mockSession.call).toHaveBeenCalledWith(
      "terminal_write_attached_raw",
      bytes,
      { "x-berth-terminal-id": "t1" }
    )

    transport.destroy()
    expect(mockSession.dispose).toHaveBeenCalledTimes(1)
  })

  it("sends device_fetch through the localhost pool and everything else through 127.0.0.1", async () => {
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(
      async () => new Response(null)
    )
    vi.stubGlobal("fetch", fetchMock)
    try {
      new ElectronTransport(bridge)
      const request = (
        capturedOptions as unknown as {
          request: (path: string, init: RequestInit) => Promise<Response>
        }
      ).request
      await request("/__berth/invoke/device_fetch", {})
      await request("/__berth/invoke/device_fetch_cancel", {})
      await request("/__berth/invoke/list_projects", {})
      expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
        "http://localhost:45678/__berth/invoke/device_fetch",
        "http://127.0.0.1:45678/__berth/invoke/device_fetch_cancel",
        "http://127.0.0.1:45678/__berth/invoke/list_projects",
      ])
    } finally {
      vi.unstubAllGlobals()
    }
    // 宿主地址不是 127.0.0.1 时原样使用
    expect(
      hostRequestBase("http://[::1]:1", "/__berth/invoke/device_fetch")
    ).toBe("http://[::1]:1")
  })

  it("manages event subscriptions, local app events and browser events", async () => {
    const transport = new ElectronTransport(bridge)
    const received: unknown[] = []

    const unsub = await transport.subscribe("terminal://exit/t1", (payload) => {
      received.push(payload)
    })
    expect(mockSession.setEvents).toHaveBeenCalledWith(["terminal://exit/t1"])

    capturedOptions?.onEvent("terminal://exit/t1", { terminalId: "t1" })
    expect(received).toEqual([{ terminalId: "t1" }])

    const branchEvents: unknown[] = []
    const unsubBranch = await transport.subscribe(
      "folder://git-branch-changed",
      (payload) => branchEvents.push(payload)
    )
    await emitAppEvent("folder://git-branch-changed", { folder_id: 7 })
    expect(branchEvents).toEqual([{ folder_id: 7 }])

    const navEvents: unknown[] = []
    const unsubNav = await transport.subscribe(
      "browser://navigated",
      (payload) => navEvents.push(payload)
    )
    bridge._emitBrowserEvent?.("browser://navigated", {
      tabId: "b1",
      url: "https://example.com",
    })
    expect(navEvents).toEqual([{ tabId: "b1", url: "https://example.com" }])

    unsub()
    unsubBranch()
    unsubNav()
    expect(mockSession.setEvents).toHaveBeenLastCalledWith([])
    transport.destroy()
  })

  it("registers and disposes terminal channels without Tauri Channel", () => {
    const transport = new ElectronTransport(bridge)
    const packets: Array<{ index: number; message: ArrayBuffer }> = []

    const channel = transport.registerTerminalChannel((packet) => {
      packets.push(packet)
    })
    expect(channel.ref).toBe(`__CHANNEL__:${channel.channelId}`)
    expect(capturedOptions?.alive(channel.channelId)).toBe(true)
    expect(isElectronTerminalChannelAlive(channel.channelId)).toBe(true)

    const buf = new ArrayBuffer(4)
    deliverElectronTerminalChannel(channel.channelId, {
      index: 0,
      message: buf,
    })
    expect(packets).toHaveLength(1)
    expect(packets[0].message).toBe(buf)

    channel.dispose()
    expect(capturedOptions?.alive(channel.channelId)).toBe(false)
    expect(isElectronTerminalChannelAlive(channel.channelId)).toBe(false)
    transport.destroy()
  })

  it("routes all whitelisted desktop commands to window.berthDesktop", async () => {
    const transport = new ElectronTransport(bridge)

    await transport.call("send_notification", {
      title: "Done",
      body: "Build passed",
    })
    expect(bridge.notification?.send).toHaveBeenCalledWith(
      "Done",
      "Build passed"
    )

    await transport.call("open_logs_dir")
    expect(bridge.opener?.openLogsDir).toHaveBeenCalledTimes(1)

    await transport.call("update_traffic_light_position", { zoom: 120 })
    expect(bridge.window?.setTrafficLightPosition).toHaveBeenCalledWith(14, 25)

    await transport.call("update_traffic_light_position", { x: 18, y: 24 })
    expect(bridge.window?.setTrafficLightPosition).toHaveBeenCalledWith(18, 24)

    await transport.call("set_tray_locale", { locale: "zh-CN" })
    expect(bridge.window?.setTrayLocale).toHaveBeenCalledWith("zh-CN")

    await transport.call("start_file_drag", {
      path: "/tmp/demo.md",
      iconPath: "/tmp/icon.png",
    })
    expect(bridge.fileDrag?.startDrag).toHaveBeenCalledWith(
      ["/tmp/demo.md"],
      "/tmp/icon.png"
    )

    const files = await transport.call("clipboard_read_files")
    expect(files).toEqual([
      { absPath: "/tmp/a.txt", name: "a.txt", kind: "file" },
      { absPath: "/tmp/dir/", name: "dir", kind: "dir" },
    ])

    await transport.call("clipboard_write_files", { paths: ["/tmp/a.txt"] })
    expect(bridge.fileClipboard?.writeFiles).toHaveBeenCalledWith([
      "/tmp/a.txt",
    ])

    const browserRes = await transport.call("browser_action", {
      args: { action: "list" },
    })
    expect(browserRes).toEqual({ tabs: [] })
    expect(bridge.browser?.action).toHaveBeenCalledWith("list", {})

    const updateState = await transport.call<{
      seq: number
      status: string
      version?: string
    }>("app_update_state")
    expect(updateState).toEqual({
      seq: 1,
      status: "ready_to_restart",
      version: "0.43.0",
    })

    const checked = await transport.call("app_update_check")
    expect(bridge.update?.check).toHaveBeenCalledTimes(1)
    expect(checked).toEqual({ seq: 2, status: "idle", version: "0.43.0" })

    await transport.call("perform_app_update")
    expect(bridge.update?.perform).toHaveBeenCalledTimes(1)

    await expect(transport.call("restart_app")).resolves.toBe(true)
    expect(bridge.update?.restart).toHaveBeenCalledTimes(1)

    // 以上桌面命令都在 Electron 内处理，不走宿主 RPC
    expect(mockSession.call).not.toHaveBeenCalled()

    transport.destroy()
  })

  it("switches hostBaseUrl and reconnects RemoteSession on berth:host-changed without reloading", () => {
    const bridge = createFullBridge()
    const transport = new ElectronTransport(bridge)

    expect(capturedOptions?.base()).toBe("http://127.0.0.1:45678")
    expect(capturedOptions?.eventsMuxOrigin?.()).toBe("http://127.0.0.1:45678")
    const localEvents: string[] = []
    const stop = subscribeLocalAppEvent(({ event }) => localEvents.push(event))

    bridge._emitHostChanged?.({
      hostBaseUrl: "http://127.0.0.1:49999",
      pluginToken: "plugin-tok-2",
    })

    expect(capturedOptions?.base()).toBe("http://127.0.0.1:49999")
    expect(capturedOptions?.eventsMuxOrigin?.()).toBe("http://127.0.0.1:49999")
    expect(mockSession.reconnect).toHaveBeenCalledTimes(1)
    expect(bridge.reloadWindow).not.toHaveBeenCalled()

    expect(localEvents).toEqual([HOST_REPLACED_EVENT])
    capturedOptions?.onReset()
    expect(localEvents).toEqual([HOST_REPLACED_EVENT, HOST_EVENTS_LOST_EVENT])

    // 重复推送相同地址不重复重连
    bridge._emitHostChanged?.({
      hostBaseUrl: "http://127.0.0.1:49999",
      pluginToken: "plugin-tok-2",
    })
    expect(mockSession.reconnect).toHaveBeenCalledTimes(1)
    expect(localEvents).toHaveLength(2)

    stop()
    transport.destroy()
  })
})
