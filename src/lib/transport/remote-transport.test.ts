import { afterEach, describe, expect, it, vi } from "vitest"
import type { BerthRemoteBridge } from "./detect"
import { isTerminalChannelCapable } from "./electron-transport"
import { RemoteTransport } from "./remote-transport"
import { emitAppEvent } from "@/lib/desktop/platform"

function createMockRemoteBridge(): {
  bridge: BerthRemoteBridge
  emitRemote: (event: string, payload: unknown) => void
  unsubSpy: ReturnType<typeof vi.fn>
} {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const unsubSpy = vi.fn()
  let nextChannelId = 1
  const channels = new Map<
    number,
    (packet: { index: number; message: ArrayBuffer }) => void
  >()

  const bridge: BerthRemoteBridge = {
    isRemote: true,
    invoke: vi.fn(async () => ({ ok: true })) as BerthRemoteBridge["invoke"],
    subscribe: vi.fn((event, handler) => {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      const wrapped = handler as (payload: unknown) => void
      set.add(wrapped)
      return () => {
        unsubSpy(event)
        listeners.get(event)?.delete(wrapped)
      }
    }),
    registerTerminalChannel: vi.fn((handler) => {
      const channelId = nextChannelId++
      channels.set(channelId, handler)
      return {
        channelId,
        ref: `__CHANNEL__:${channelId}`,
        dispose: () => {
          channels.delete(channelId)
        },
      }
    }),
    deliverTerminalChannel: (channelId, packet) => {
      channels.get(channelId)?.(packet)
    },
    isTerminalChannelAlive: (channelId) => channels.has(channelId),
  }

  return {
    bridge,
    unsubSpy,
    emitRemote(event, payload) {
      for (const handler of [...(listeners.get(event) ?? [])]) {
        handler(payload)
      }
    },
  }
}

describe("RemoteTransport", () => {
  const originalWindow = globalThis.window

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    })
  })

  it("forwards call, callRaw, signal and terminal channel registration to window.__BERTH_REMOTE__", async () => {
    const { bridge } = createMockRemoteBridge()
    const transport = new RemoteTransport(bridge)
    expect(transport.isDesktop()).toBe(true)
    expect(isTerminalChannelCapable(transport)).toBe(true)

    await transport.call("list_folders", { limit: 10 })
    expect(bridge.invoke).toHaveBeenCalledWith("list_folders", { limit: 10 })

    const controller = new AbortController()
    await transport.call(
      "read_file",
      { path: "/a" },
      { signal: controller.signal }
    )
    expect(bridge.invoke).toHaveBeenCalledWith(
      "read_file",
      { path: "/a" },
      { signal: controller.signal }
    )

    const body = new Uint8Array([1, 2, 3])
    await transport.callRaw("terminal_write_attached_raw", body, {
      "x-berth-terminal-id": "t1",
    })
    expect(bridge.invoke).toHaveBeenCalledWith(
      "terminal_write_attached_raw",
      body,
      { headers: { "x-berth-terminal-id": "t1" } }
    )

    const onPacket = vi.fn()
    const reg = transport.registerTerminalChannel(onPacket)
    expect(reg.ref).toBe("__CHANNEL__:1")
    expect(bridge.isTerminalChannelAlive(reg.channelId)).toBe(true)

    const pkt = { index: 0, message: new ArrayBuffer(4) }
    bridge.deliverTerminalChannel(reg.channelId, pkt)
    expect(onPacket).toHaveBeenCalledWith(pkt)

    reg.dispose()
    expect(bridge.isTerminalChannelAlive(reg.channelId)).toBe(false)
    transport.destroy()
  })

  it("receives both remote bridge events and local app events, and unsubscribes idempotently", async () => {
    const { bridge, emitRemote, unsubSpy } = createMockRemoteBridge()
    const transport = new RemoteTransport(bridge)
    const received: unknown[] = []
    const unsub = await transport.subscribe("folder://changed", (payload) => {
      received.push(payload)
    })

    emitRemote("folder://changed", { from: "remote" })
    emitAppEvent("folder://changed", { from: "local" })
    expect(received).toEqual([{ from: "remote" }, { from: "local" }])

    unsub()
    unsub()
    expect(unsubSpy).toHaveBeenCalledTimes(1)

    emitRemote("folder://changed", { from: "after" })
    emitAppEvent("folder://changed", { from: "after-local" })
    expect(received).toEqual([{ from: "remote" }, { from: "local" }])

    transport.destroy()
  })

  it("throws when window.__BERTH_REMOTE__ is unavailable", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    })
    expect(() => new RemoteTransport()).toThrow(/__BERTH_REMOTE__/)
  })
})
