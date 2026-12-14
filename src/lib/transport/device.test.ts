import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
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
  listDeviceTerminals,
  parseDeviceFolderId,
  parseDeviceRef,
  routeArgs,
  routeHeaders,
  subscribeDevices,
} from "./device"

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
    // 类实例（Tauri Channel）原样保留，不被深拷贝成普通对象。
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

const sessions = vi.hoisted(
  () =>
    [] as {
      base: () => Promise<string>
      request: (path: string, init: RequestInit) => Promise<Response>
      deliver: (channel: number, packet: unknown) => void
      alive: (channel: number) => boolean
      onEvent: (name: string, payload: unknown) => void
    }[]
)
vi.mock("./remote-line", () => ({
  createRemoteSession: (options: {
    base: () => Promise<string>
    request: (path: string, init: RequestInit) => Promise<Response>
    deliver: (channel: number, packet: unknown) => void
    alive: (channel: number) => boolean
    onEvent: (name: string, payload: unknown) => void
  }) => {
    sessions.push(options)
    return {
      open: true,
      setEvents: () => {},
      call: async () => null,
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

  it("routes device base/request via hostBaseUrl + /__berth/device/<id> in Electron without Tauri invoke", async () => {
    const originalWindow = globalThis.window
    const originalFetch = globalThis.fetch
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError")
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
    )

    try {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          berthDesktop: {
            isDesktop: true,
            hostBaseUrl: "http://127.0.0.1:45678",
            reloadWindow: async () => {},
            getVersion: async () => "0.43.0",
            exit: async () => {},
          },
        },
      })
      globalThis.fetch = fetchMock as typeof fetch
      invokeMock.mockClear()

      deviceSession(55, async () => 50555)
      const session = sessions.at(-1)!

      // base() 走 hostBaseUrl + /__berth/device/55
      expect(await session.base()).toBe(
        "http://127.0.0.1:45678/__berth/device/55"
      )

      // request() 走 fetch 且保留 AbortSignal，不触发 Tauri invoke
      const controller = new AbortController()
      const res = await session.request("/__berth/call", {
        method: "POST",
        body: "{}",
        signal: controller.signal,
      })
      expect(res.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:45678/__berth/device/55/__berth/call",
        expect.objectContaining({
          method: "POST",
          body: "{}",
          signal: controller.signal,
        })
      )
      expect(invokeMock).not.toHaveBeenCalled()

      // AbortSignal 中止语义保留
      controller.abort()
      await expect(
        session.request("/__berth/call", {
          method: "POST",
          signal: controller.signal,
        })
      ).rejects.toThrow("Aborted")

      // 无远程桥接时 alive/deliver 安全工作不抛错
      expect(session.alive(999)).toBe(false)
      expect(() =>
        session.deliver(999, { index: 0, message: new ArrayBuffer(0) })
      ).not.toThrow()
    } finally {
      forgetDevice(55)
      globalThis.fetch = originalFetch
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      })
    }
  })
})
