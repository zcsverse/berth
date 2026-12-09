import { describe, expect, it, vi } from "vitest"
import {
  deviceFolderId,
  deviceSession,
  devicePath,
  deviceTerminalId,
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
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}))

const sessions = vi.hoisted(
  () =>
    [] as {
      base: () => Promise<string>
      request: (path: string, init: RequestInit) => Promise<Response>
      onEvent: (name: string, payload: unknown) => void
    }[]
)
vi.mock("./remote-line", () => ({
  createRemoteSession: (options: {
    base: () => Promise<string>
    request: (path: string, init: RequestInit) => Promise<Response>
    onEvent: (name: string, payload: unknown) => void
  }) => {
    sessions.push(options)
    return { open: true, setEvents: () => {}, call: async () => null }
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

  it("preserves content-type via berth-content-type across Tauri raw invoke", async () => {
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
    await session.base()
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
    const passedHeaders = invokeMock.mock.calls.at(-1)?.[2]?.headers as Record<
      string,
      string
    >
    expect(passedHeaders["content-type"]).toBeUndefined()
  })
})
