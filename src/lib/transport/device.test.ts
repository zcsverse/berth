import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import {
  HOST_EVENTS_LOST_EVENT,
  subscribeLocalAppEvent,
} from "@/lib/desktop/platform"
import { ElectronTransport } from "./electron-transport"
import {
  RESULT_IDS,
  adoptNodeTerminals,
  deviceCall,
  deviceConversationId,
  deviceFolderId,
  deviceOf,
  deviceSession,
  devicePath,
  deviceTerminalId,
  forgetDevice,
  hasRemoteDevices,
  listDeviceTerminals,
  parseDeviceFolderId,
  parseDeviceRef,
  routeArgs,
  routeHeaders,
  subscribeDevices,
} from "./device"
import { withDeviceRouting } from "./index"
import type { Transport } from "./types"
import type { RemoteLiveness } from "./remote-line"
import type { DeviceLine, DeviceLineHost } from "./device"

describe("device routing", () => {
  it("local calls stay local", () => {
    expect(routeArgs({ rootPath: "/home/a", folderId: 3 })).toBeNull()
    expect(routeArgs(undefined)).toBeNull()
  })

  it("calls on a device project go to that device with its own values", () => {
    expect(
      routeArgs({
        rootPath: devicePath(4, "/srv/app"),
        path: "src/main.ts",
        folderId: deviceFolderId(4, 12),
      })
    ).toEqual({
      deviceId: 4,
      args: { rootPath: "/srv/app", path: "src/main.ts", folderId: 12 },
    })
  })

  it("a device conversation id routes the call to that device", () => {
    expect(
      routeArgs({ conversationId: deviceConversationId(4, 31), read: {} })
    ).toEqual({ deviceId: 4, args: { conversationId: 31, read: {} } })
    expect(routeArgs({ conversationId: 31 })).toBeNull()
  })

  it("deviceOf reads the device from a folder id, path or terminal id", () => {
    expect(deviceOf(deviceFolderId(4, 12))).toBe(4)
    expect(deviceOf(devicePath(5, "/srv/app"))).toBe(5)
    expect(deviceOf(deviceTerminalId(6, "t-1"))).toBe(6)
    expect(deviceOf(12)).toBe(0)
    expect(deviceOf("/home/a")).toBe(0)
    expect(deviceOf("t-1")).toBe(0)
    expect(deviceOf(null)).toBe(0)
    expect(deviceOf(undefined)).toBe(0)
  })

  it("ids round-trip and never collide with local ids", () => {
    expect(parseDeviceFolderId(deviceFolderId(7, 999))).toEqual({
      deviceId: 7,
      folderId: 999,
    })
    expect(parseDeviceFolderId(5)).toBeNull()
  })

  it("rejects a call spanning two devices", () => {
    expect(() =>
      routeArgs({ a: devicePath(1, "/x"), b: devicePath(2, "/y") })
    ).toThrow()
  })

  it("terminal ids route to their device and come back as the raw id", () => {
    const channel = new (class Channel {
      id = 9
      toJSON() {
        return "__CHANNEL__:9"
      }
    })()
    const routed = routeArgs({
      terminalId: deviceTerminalId(4, "abc.1"),
      clientId: "c",
      onOutput: channel,
    })
    expect(routed?.deviceId).toBe(4)
    expect(routed?.args.terminalId).toBe("abc.1")
    // 类实例原样保留，不被深拷贝成普通对象。
    expect(routed?.args.onOutput).toBe(channel)
    expect(parseDeviceRef(devicePath(4, "/srv/a"))).toEqual({
      deviceId: 4,
      value: "/srv/a",
    })
  })

  it("raw calls route by any header carrying a device ref", () => {
    expect(
      routeHeaders({ "x-berth-path": encodeURIComponent("/home/a b.pdf") })
    ).toBeNull()
    expect(
      routeHeaders({
        "x-berth-path": encodeURIComponent(devicePath(4, "/srv/a b.pdf")),
      })
    ).toEqual({
      deviceId: 4,
      headers: { "x-berth-path": encodeURIComponent("/srv/a b.pdf") },
    })
    expect(
      routeHeaders({
        "x-berth-terminal-id": encodeURIComponent(deviceTerminalId(2, "t.1")),
        "x-berth-input-sequence": "5",
      })
    ).toEqual({
      deviceId: 2,
      headers: { "x-berth-terminal-id": "t.1", "x-berth-input-sequence": "5" },
    })
  })
})

const invokeMock = vi.hoisted(() => vi.fn())
const sessionCallMock = vi.hoisted(() => vi.fn(async () => null))

const sessions = vi.hoisted(
  () =>
    [] as {
      base: () => Promise<string>
      eventsMuxOrigin?: () => string | undefined
      request: (path: string, init: RequestInit) => Promise<Response>
      deliver: (channel: number, packet: unknown) => void
      alive: (channel: number) => boolean
      onEvent: (name: string, payload: unknown) => void
      onReset: () => void
      liveness?: RemoteLiveness
    }[]
)
vi.mock("./remote-line", () => ({
  createRemoteSession: (options: {
    base: () => Promise<string>
    eventsMuxOrigin?: () => string | undefined
    request: (path: string, init: RequestInit) => Promise<Response>
    deliver: (channel: number, packet: unknown) => void
    alive: (channel: number) => boolean
    onEvent: (name: string, payload: unknown) => void
    onReset: () => void
  }) => {
    sessions.push(options)
    return {
      open: true,
      setEvents: () => {},
      call: sessionCallMock,
      dispose: () => {},
    }
  },
}))

describe("device broadcasts", () => {
  it("unscoped wake-ups arrive without a path; scoped ones need one", () => {
    deviceSession(7, async () => 1)
    const wake = vi.fn()
    const scoped = vi.fn()
    const offWake = subscribeDevices("agent://changed", wake, false)
    const offScoped = subscribeDevices("agent://changed", scoped)
    sessions.at(-1)!.onEvent("agent://changed", null)
    expect(wake).toHaveBeenCalledTimes(1)
    expect(scoped).not.toHaveBeenCalled()
    offWake()
    offScoped()
    sessions.at(-1)!.onEvent("agent://changed", null)
    expect(wake).toHaveBeenCalledTimes(1)
  })

  it("preserves content-type via berth-content-type across remote bridge raw invoke", async () => {
    const originalWindow = globalThis.window
    const deliverTerminalChannel = vi.fn()
    const isTerminalChannelAlive = vi.fn(() => true)
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "https://remote.example" },
        __BERTH_REMOTE__: {
          isRemote: true as const,
          invoke: invokeMock,
          subscribe: () => () => {},
          registerTerminalChannel: () => ({
            channelId: 1,
            ref: "__CHANNEL__:1",
            dispose: () => {},
          }),
          deliverTerminalChannel,
          isTerminalChannelAlive,
        },
      },
    })
    try {
      const head = new TextEncoder().encode(
        JSON.stringify({
          status: 200,
          headers: [["content-type", "application/json"]],
        })
      )
      const payload = new TextEncoder().encode("{}")
      const raw = new Uint8Array(4 + head.length + payload.length)
      new DataView(raw.buffer).setUint32(0, head.length)
      raw.set(head, 4)
      raw.set(payload, 4 + head.length)
      invokeMock.mockResolvedValueOnce(raw.buffer)

      deviceSession(8, async () => 48008)
      const session = sessions.at(-1)!
      expect(await session.base()).toBe(`${location.origin}/__berth/device/8`)
      const body = new TextEncoder().encode('{"folderId":1}')
      const res = await session.request("/__berth/invoke/get_file_tree", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "berth-call": "p:1",
        },
      })

      expect(res.status).toBe(200)
      expect(invokeMock).toHaveBeenCalledWith(
        "device_fetch",
        expect.any(Uint8Array),
        expect.objectContaining({
          headers: expect.objectContaining({
            "berth-device": "8",
            "berth-path": "/__berth/invoke/get_file_tree",
            "berth-method": "POST",
            "berth-content-type": "application/json",
            "berth-call": "p:1",
          }),
        })
      )
      const passedHeaders = invokeMock.mock.calls.at(-1)?.[2]
        ?.headers as Record<string, string>
      expect(passedHeaders["content-type"]).toBeUndefined()

      expect(session.alive(42)).toBe(true)
      expect(isTerminalChannelAlive).toHaveBeenCalledWith(42)
      const pkt = { index: 0, message: new ArrayBuffer(0) }
      session.deliver(42, pkt)
      expect(deliverTerminalChannel).toHaveBeenCalledWith(42, pkt)
    } finally {
      forgetDevice(8)
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      })
    }
  })
})

it("tells subscribers which device lost this page's state", () => {
  deviceSession(66, async () => 1)
  const seen: unknown[] = []
  const off = subscribeLocalAppEvent((detail) => seen.push(detail))
  sessions.at(-1)!.onReset()
  expect(seen).toEqual([
    { event: HOST_EVENTS_LOST_EVENT, payload: { deviceId: 66 } },
  ])
  off()
  forgetDevice(66)
})

describe("device liveness", () => {
  it("turns node-status into liveness and takes the port only when the host says online", async () => {
    let handler:
      | ((payload: { deviceId: number; line?: DeviceLine }) => void)
      | null = null
    const host: DeviceLineHost = {
      watch: vi.fn(async (next) => {
        handler = next
        return () => {
          handler = null
        }
      }),
      reconnect: vi.fn(async () => ({ state: "connecting" as const })),
    }
    const connect = vi.fn(async () => 50077)
    deviceSession(77, connect, host)
    const { liveness } = sessions.at(-1)!
    expect(liveness).toBeDefined()
    const seen: DeviceLine[] = []
    const off = liveness!.subscribe((line) => seen.push(line))
    await new Promise((resolve) => setTimeout(resolve, 0))
    // 初始状态取自 `device.reconnect { deviceId }`；没 online 不取端口
    expect(host.reconnect).toHaveBeenCalledWith(77)
    expect(seen).toEqual([{ state: "connecting" }])
    expect(connect).not.toHaveBeenCalled()

    // 别的设备的推送不管
    handler!({ deviceId: 78, line: { state: "online" } })
    expect(connect).not.toHaveBeenCalled()
    // online 时取一次端口，重复的 online（心跳推送）不再取
    handler!({ deviceId: 77, line: { state: "online" } })
    handler!({ deviceId: 77, line: { state: "online" } })
    expect(connect).toHaveBeenCalledTimes(1)
    expect(seen.at(-1)).toEqual({ state: "online" })
    // 离开 online 端口作废，下次 online 重取（宿主借此重新判定对方 GUI）
    handler!({
      deviceId: 77,
      line: { state: "unavailable", reason: "device.windowUnavailable" },
    })
    expect(seen.at(-1)).toEqual({
      state: "unavailable",
      reason: "device.windowUnavailable",
    })
    handler!({ deviceId: 77, line: { state: "online" } })
    expect(connect).toHaveBeenCalledTimes(2)
    // 没有 node-status 的推送（旧宿主）不当状态
    handler!({ deviceId: 77 })
    expect(seen).toHaveLength(5)

    // 复核即 `device.reconnect`
    liveness!.recheck()
    expect(host.reconnect).toHaveBeenCalledTimes(2)
    off()
    expect(handler).toBeNull()
    forgetDevice(77)
  })
})

describe("device result identities", () => {
  const callWith = (command: string, value: unknown) =>
    deviceCall(
      { session: { call: async () => value } } as unknown as Parameters<
        typeof deviceCall
      >[0],
      4,
      command,
      {}
    )

  it("registered result paths come back with local identities", async () => {
    const resolved = await callWith("resolve_project_agent_session", {
      conversation: { id: 31, folder_id: 12 },
      deleted: false,
    })
    expect(resolved).toEqual({
      conversation: {
        id: deviceConversationId(4, 31),
        folder_id: deviceFolderId(4, 12),
      },
      deleted: false,
    })
    const folder = await callWith("update_folder_alias", {
      id: 12,
      project_id: 3,
      project: { main_folder_id: 12, name: "p" },
    })
    expect(folder).toEqual({
      id: deviceFolderId(4, 12),
      project_id: null,
      project: { main_folder_id: deviceFolderId(4, 12), name: "p" },
    })
  })

  // 守护：api.ts 里返回带主键实体的命令，要么登记换身份，要么写明为什么不用。
  it("every command returning an id-keyed entity is registered or exempt", () => {
    const exempt: Record<string, string> = {
      list_all_conversations: "无设备参数，只查本机",
      list_open_folder_details: "无设备参数，只查本机",
      list_all_folder_details: "无设备参数，只查本机",
    }
    const api = readFileSync("src/lib/api.ts", "utf8")
    const entity =
      /FolderDetail|DbConversationSummary|DbConversationDetail|ResolveProjectAgentSessionResult/
    const commands = [
      ...api.matchAll(
        /export (?:async )?function \w+\([^)]*?\)\s*:\s*Promise<([^{]*?)>\s*\{([\s\S]*?)\n\}/g
      ),
    ]
      .filter(([, ret]) => entity.test(ret))
      .flatMap(([, , body]) =>
        [...body.matchAll(/call(?:<[^>]*>)?\(\s*"([a-z_]+)"/g)].map((m) => m[1])
      )
    expect(commands.length).toBeGreaterThan(5)
    const missing = commands.filter(
      (command) => !(command in RESULT_IDS) && !(command in exempt)
    )
    expect(missing).toEqual([])
  })
})

describe("device terminal inventory", () => {
  it("adopts node terminals in local identity, authoritative only while online", async () => {
    adoptNodeTerminals(97, [
      {
        terminalId: "t1",
        folderId: 2,
        ownership: "project",
        title: "zsh",
        initialCwd: "/home/u/app",
        cwd: "/home/u/app/src",
        agentId: "claude",
        status: "running",
      },
      {
        terminalId: "t2",
        folderId: null,
        ownership: "independent",
        title: "bash",
        initialCwd: null,
        cwd: "/tmp",
        agentId: null,
        status: "running",
      },
    ])

    // 离线：清单不作准，也不出现在合成清单里。
    expect(await listDeviceTerminals(() => false)).toEqual({
      descriptors: [],
      authoritative: [],
    })

    const online = await listDeviceTerminals((id) => id === 97)
    expect(online.authoritative).toEqual([97])
    expect(online.descriptors).toMatchObject([
      {
        terminalId: deviceTerminalId(97, "t1"),
        folderId: deviceFolderId(97, 2),
        initialCwd: "/home/u/app",
        agentId: "claude",
        status: "running",
      },
      {
        terminalId: deviceTerminalId(97, "t2"),
        folderId: null,
        initialCwd: "/tmp",
      },
    ])

    forgetDevice(97)
    expect((await listDeviceTerminals(() => true)).authoritative).toEqual([])
  })

  it("an empty node list is authoritative; null is not", async () => {
    adoptNodeTerminals(98, [])
    expect(await listDeviceTerminals(() => true)).toEqual({
      descriptors: [],
      authoritative: [98],
    })

    adoptNodeTerminals(98, null)
    expect((await listDeviceTerminals(() => true)).authoritative).toEqual([])
  })

  it("routes device base via /__berth/device/<id> and requests via host device_fetch in Electron", async () => {
    const originalWindow = globalThis.window
    const originalFetch = globalThis.fetch
    const fetchMock = vi.fn()
    let transport: ElectronTransport | null = null

    try {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          addEventListener: () => {},
          removeEventListener: () => {},
          berthDesktop: {
            isDesktop: true,
            hostBaseUrl: "http://127.0.0.1:45678",
            getHostBaseUrl: () => "http://127.0.0.1:45678",
            onHostChanged: () => () => {},
            reloadWindow: async () => {},
            getVersion: async () => "0.43.0",
            exit: async () => {},
          },
        },
      })
      globalThis.fetch = fetchMock as typeof fetch
      invokeMock.mockClear()
      sessionCallMock.mockReset()
      sessionCallMock.mockResolvedValue(null)

      transport = new ElectronTransport()

      const head = new TextEncoder().encode(
        JSON.stringify({
          status: 200,
          headers: [["content-type", "application/json"]],
        })
      )
      const payload = new TextEncoder().encode('{"ok":true}')
      const raw = new Uint8Array(4 + head.length + payload.length)
      new DataView(raw.buffer).setUint32(0, head.length)
      raw.set(head, 4)
      raw.set(payload, 4 + head.length)
      sessionCallMock.mockResolvedValueOnce(raw.buffer)

      deviceSession(55, async () => 50555)
      const session = sessions.at(-1)!

      // base() 仍走 hostBaseUrl + /__berth/device/55（供 SSE / WS 流式专线使用）
      expect(await session.base()).toBe(
        "http://127.0.0.1:45678/__berth/device/55"
      )
      // eventsMuxOrigin() 返回 hostBaseUrl，确保跨设备事件流复用 /__berth/events-ws 聚合通道
      expect(session.eventsMuxOrigin?.()).toBe("http://127.0.0.1:45678")

      // request() 走本机宿主 device_fetch，不再直接 fetch /__berth/device/55/*
      const controller = new AbortController()
      const res = await session.request("/__berth/invoke/get_file_tree", {
        method: "POST",
        body: '{"folderId":1}',
        headers: {
          "content-type": "application/json",
          "berth-call": "p:55",
        },
        signal: controller.signal,
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(invokeMock).not.toHaveBeenCalled()
      expect(sessionCallMock).toHaveBeenCalledTimes(1)
      const [cmd, passedBody, passedHeaders, passedSignal] =
        sessionCallMock.mock.calls.at(-1) as [
          string,
          Uint8Array,
          Record<string, string>,
          AbortSignal,
        ]
      expect(cmd).toBe("device_fetch")
      expect(ArrayBuffer.isView(passedBody)).toBe(true)
      expect(new TextDecoder().decode(passedBody)).toBe('{"folderId":1}')
      expect(passedHeaders).toEqual(
        expect.objectContaining({
          "berth-device": "55",
          "berth-path": "/__berth/invoke/get_file_tree",
          "berth-method": "POST",
          "berth-content-type": "application/json",
          "berth-call": "p:55",
          "berth-token": expect.any(String),
        })
      )
      expect(passedHeaders["content-type"]).toBeUndefined()
      expect(passedSignal).toBe(controller.signal)

      // 在途 AbortSignal 会触发 device_fetch_cancel 并抛出 AbortError
      const inFlightController = new AbortController()
      let rejectInFlight: ((err: unknown) => void) | null = null
      sessionCallMock.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectInFlight = reject
          })
      )
      const pending = session.request("/__berth/invoke/read_file", {
        method: "POST",
        body: "{}",
        signal: inFlightController.signal,
      })
      // 等待 await port 微任务进入 deviceFetch
      await Promise.resolve()
      const inFlightToken = (
        sessionCallMock.mock.calls.at(-1)?.[2] as Record<string, string>
      )["berth-token"]
      inFlightController.abort()
      rejectInFlight?.(new DOMException("Aborted", "AbortError"))
      await expect(pending).rejects.toThrow("Aborted")
      expect(sessionCallMock).toHaveBeenCalledWith(
        "device_fetch_cancel",
        { token: inFlightToken },
        undefined,
        undefined
      )

      // 已中止的 AbortSignal 直接拒绝，不再发起请求
      const callsBefore = sessionCallMock.mock.calls.length
      controller.abort()
      await expect(
        session.request("/__berth/invoke/list_folders", {
          method: "POST",
          signal: controller.signal,
        })
      ).rejects.toThrow("Aborted")
      expect(sessionCallMock.mock.calls.length).toBe(callsBefore)

      // 无远程桥接时 alive/deliver 安全工作不抛错
      expect(session.alive(999)).toBe(false)
      expect(() =>
        session.deliver(999, { index: 0, message: new ArrayBuffer(0) })
      ).not.toThrow()
    } finally {
      transport?.destroy()
      forgetDevice(55)
      globalThis.fetch = originalFetch
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      })
    }
  })

  it("ensures connect() completes before device_fetch even when request() runs before base()", async () => {
    const originalWindow = globalThis.window
    let transport: ElectronTransport | null = null

    try {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          addEventListener: () => {},
          removeEventListener: () => {},
          berthDesktop: {
            isDesktop: true,
            hostBaseUrl: "http://127.0.0.1:45678",
            getHostBaseUrl: () => "http://127.0.0.1:45678",
            onHostChanged: () => () => {},
            reloadWindow: async () => {},
            getVersion: async () => "0.43.0",
            exit: async () => {},
          },
        },
      })
      sessionCallMock.mockReset()
      sessionCallMock.mockResolvedValue(null)
      transport = new ElectronTransport()

      const head = new TextEncoder().encode(
        JSON.stringify({ status: 204, headers: [] })
      )
      const raw = new Uint8Array(4 + head.length)
      new DataView(raw.buffer).setUint32(0, head.length)
      raw.set(head, 4)
      sessionCallMock.mockResolvedValueOnce(raw.buffer)

      let resolveConnect!: (port: number) => void
      const connect = vi.fn(
        () =>
          new Promise<number>((resolve) => {
            resolveConnect = resolve
          })
      )

      deviceSession(56, connect)
      const session = sessions.at(-1)!

      // 未调用 base()，直接发 request()：应先触发并等待 connect()
      const reqPromise = session.request("/__berth/ping", { method: "GET" })
      expect(connect).toHaveBeenCalledTimes(1)
      await Promise.resolve()
      expect(sessionCallMock).not.toHaveBeenCalled()

      // connect() 完成后才真正发 device_fetch，且随后 base() 复用同一端口不重连
      resolveConnect(50556)
      const res = await reqPromise
      expect(res.status).toBe(204)
      expect(sessionCallMock).toHaveBeenCalledTimes(1)
      expect(await session.base()).toBe(
        "http://127.0.0.1:45678/__berth/device/56"
      )
      expect(connect).toHaveBeenCalledTimes(1)
    } finally {
      transport?.destroy()
      forgetDevice(56)
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      })
    }
  })
})

describe("withDeviceRouting zero-copy fast path", () => {
  it("passes original args reference without cloning when no remote devices are registered", async () => {
    // 清理前面用例注册的设备会话，确保进入无远端设备快路径。
    forgetDevice(7)
    expect(hasRemoteDevices()).toBe(false)

    const baseCall = vi.fn(async () => ({ ok: true }))
    const base: Transport = {
      call: baseCall as Transport["call"],
      subscribe: async () => () => {},
      isDesktop: () => true,
    }
    const routed = withDeviceRouting(base)
    const args = {
      rootPath: "/home/local/repo",
      folderId: 3,
      nested: { items: ["a", "b"] },
    }

    await routed.call("get_file_tree", args)
    expect(baseCall).toHaveBeenCalledTimes(1)
    // 严格校验同一对象引用（零拷贝）
    expect(baseCall.mock.calls[0]?.[1]).toBe(args)
  })

  it("returns original args reference when remote devices exist but args have no remote refs", async () => {
    deviceSession(88, async () => 50088)
    try {
      expect(hasRemoteDevices()).toBe(true)
      const baseCall = vi.fn(async () => ({ ok: true }))
      const base: Transport = {
        call: baseCall as Transport["call"],
        subscribe: async () => () => {},
        isDesktop: () => true,
      }
      const routed = withDeviceRouting(base)
      const args = {
        rootPath: "/home/local/repo",
        folderId: 12,
        nested: { list: [1, 2, "plain"] },
      }

      expect(routeArgs(args)).toBeNull()
      await routed.call("get_file_tree", args)
      expect(baseCall).toHaveBeenCalledTimes(1)
      expect(baseCall.mock.calls[0]?.[1]).toBe(args)
    } finally {
      forgetDevice(88)
    }
  })

  it("answers to the local host stay local even when they mention another device", async () => {
    sessionCallMock.mockReset()
    deviceSession(90, async () => 50090)
    try {
      const baseCall = vi.fn(async () => null)
      const routed = withDeviceRouting({
        call: baseCall as Transport["call"],
        subscribe: async () => () => {},
        isDesktop: () => true,
      })
      const path = devicePath(90, "/srv/a.md")
      const answer = { requestId: 1, result: { open: [{ path }] } }
      const receipt = { request: { operation: "complete", path } }

      await routed.call("content_query_complete", answer)
      await routed.call("workspace_open_file_handoff", receipt)

      expect(sessionCallMock).not.toHaveBeenCalled()
      expect(baseCall.mock.calls).toEqual([
        ["content_query_complete", answer, undefined],
        ["workspace_open_file_handoff", receipt, undefined],
      ])
    } finally {
      forgetDevice(90)
    }
  })

  it("routes and rewrites args when hitting remote path or negated folderId", async () => {
    sessionCallMock.mockReset()
    sessionCallMock.mockResolvedValue({ ok: true })
    deviceSession(89, async () => 50089)
    try {
      const baseCall = vi.fn(async () => ({ local: true }))
      const base: Transport = {
        call: baseCall as Transport["call"],
        subscribe: async () => () => {},
        isDesktop: () => true,
      }
      const routed = withDeviceRouting(base)

      await routed.call("read_file", {
        rootPath: devicePath(89, "/srv/app"),
        folderId: deviceFolderId(89, 15),
        nested: { terminalId: deviceTerminalId(89, "t-9") },
      })

      expect(baseCall).not.toHaveBeenCalled()
      expect(sessionCallMock).toHaveBeenCalledWith(
        "read_file",
        {
          rootPath: "/srv/app",
          folderId: 15,
          nested: { terminalId: "t-9" },
        },
        undefined,
        undefined,
        undefined
      )
    } finally {
      forgetDevice(89)
    }
  })
})
