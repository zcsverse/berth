import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TerminalDescriptor } from "@/lib/types"

const api = vi.hoisted(() => ({
  listTerminalSessions: vi.fn(),
}))

vi.mock("@/lib/api", () => api)

// 记下订阅的事件回调，测试里手动触发
const events = vi.hoisted(() => new Map<string, () => void>())
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  subscribe: vi.fn(async (event: string, handler: () => void) => {
    events.set(event, handler)
    return () => {}
  }),
}))

const transport = vi.hoisted(() => ({
  listDeviceTerminals: vi.fn(),
}))
vi.mock("@/lib/transport/device", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport/device")>()),
  ...transport,
}))

import {
  _resetTerminalInventoryQuery,
  fetchTerminalInventory,
  getTerminalInventoryQueryState,
  getTerminalInventorySnapshot,
  refreshTerminalInventory,
  rereadInventoryAfterChange,
  subscribeTerminalInventory,
} from "./terminal-inventory-query"

function descriptor(id: string): TerminalDescriptor {
  return {
    terminalId: id,
    title: id,
    cwd: "/tmp",
    status: "running",
    folderId: 1,
    pid: 1,
    createdAt: "",
    agentType: null,
    shell: "bash",
  } as unknown as TerminalDescriptor
}

beforeEach(() => {
  transport.listDeviceTerminals.mockResolvedValue({
    descriptors: [],
    authoritative: [],
  })
})

afterEach(() => {
  api.listTerminalSessions.mockReset()
  _resetTerminalInventoryQuery()
})

describe("fetchTerminalInventory", () => {
  it("coalesces concurrent callers into a single API call", async () => {
    const descriptors = [descriptor("t1"), descriptor("t2")]
    let resolvePromise!: (value: TerminalDescriptor[]) => void
    api.listTerminalSessions.mockReturnValue(
      new Promise<TerminalDescriptor[]>((resolve) => {
        resolvePromise = resolve
      })
    )

    const callA = fetchTerminalInventory()
    const callB = fetchTerminalInventory()
    const callC = fetchTerminalInventory()

    // All three callers share the same underlying API call.
    expect(api.listTerminalSessions).toHaveBeenCalledTimes(1)

    resolvePromise(descriptors)

    const [resultA, resultB, resultC] = await Promise.all([callA, callB, callC])
    expect(resultA).toEqual(descriptors)
    expect(resultB).toEqual(descriptors)
    expect(resultC).toEqual(descriptors)
  })

  it("releases the in-flight slot on failure so the next call retries", async () => {
    api.listTerminalSessions
      .mockRejectedValueOnce(new Error("transport down"))
      .mockResolvedValueOnce([descriptor("t1")])

    await expect(fetchTerminalInventory()).rejects.toThrow("transport down")

    // After failure, the slot is cleared — a new call issues a fresh request.
    const result = await fetchTerminalInventory()
    expect(result).toEqual([descriptor("t1")])
    expect(api.listTerminalSessions).toHaveBeenCalledTimes(2)
  })

  it("clears the slot after a successful resolution", async () => {
    api.listTerminalSessions
      .mockResolvedValueOnce([descriptor("t1")])
      .mockResolvedValueOnce([descriptor("t2")])

    const first = await fetchTerminalInventory()
    expect(first).toEqual([descriptor("t1")])

    const second = await fetchTerminalInventory()
    expect(second).toEqual([descriptor("t2")])
    expect(api.listTerminalSessions).toHaveBeenCalledTimes(2)
  })

  it("returns the same descriptors to all concurrent callers", async () => {
    const shared = [descriptor("shared")]
    api.listTerminalSessions.mockResolvedValue(shared)

    const results = await Promise.all([
      fetchTerminalInventory(),
      fetchTerminalInventory(),
    ])

    // Both callers receive the same resolved value (identity via shared mock).
    expect(results[0]).toBe(results[1])
    expect(api.listTerminalSessions).toHaveBeenCalledTimes(1)
  })

  it("does not cache results across sequential calls", async () => {
    api.listTerminalSessions
      .mockResolvedValueOnce([descriptor("first")])
      .mockResolvedValueOnce([descriptor("second")])

    const first = await fetchTerminalInventory()
    const second = await fetchTerminalInventory()

    expect(first).toEqual([descriptor("first")])
    expect(second).toEqual([descriptor("second")])
    expect(api.listTerminalSessions).toHaveBeenCalledTimes(2)
  })
})

describe("shared terminal inventory snapshot", () => {
  it("distinguishes a failed request from a successful empty inventory", async () => {
    api.listTerminalSessions.mockResolvedValueOnce([descriptor("live")])
    await refreshTerminalInventory()

    api.listTerminalSessions.mockRejectedValueOnce(new Error("runtime down"))
    await expect(refreshTerminalInventory()).rejects.toThrow("runtime down")
    expect(getTerminalInventorySnapshot()).toHaveLength(1)
    expect(getTerminalInventoryQueryState()).toMatchObject({
      status: "error",
      hasSuccessfulSnapshot: true,
      error: "runtime down",
    })

    api.listTerminalSessions.mockResolvedValueOnce([])
    await expect(refreshTerminalInventory()).resolves.toEqual([])
    expect(getTerminalInventorySnapshot()).toEqual([])
    expect(getTerminalInventoryQueryState()).toMatchObject({
      status: "ready",
      hasSuccessfulSnapshot: true,
      error: null,
    })
  })

  it("reuses the published array when a refresh has no descriptor changes", async () => {
    api.listTerminalSessions
      .mockResolvedValueOnce([descriptor("same")])
      .mockResolvedValueOnce([descriptor("same")])

    const first = await refreshTerminalInventory()
    const second = await refreshTerminalInventory()

    expect(second).toBe(first)
    expect(getTerminalInventorySnapshot()).toBe(first)
    expect(api.listTerminalSessions).toHaveBeenCalledTimes(2)
  })

  it("does not start a periodic poll when subscribers are present", async () => {
    vi.useFakeTimers()
    try {
      api.listTerminalSessions.mockResolvedValue([descriptor("poll")])

      const listenerA = vi.fn()
      const listenerB = vi.fn()
      const unsubscribeA = subscribeTerminalInventory(listenerA)
      const unsubscribeB = subscribeTerminalInventory(listenerB)

      // Subscribe does NOT auto-refresh (no polling). Only explicit refresh
      // triggers an API call.
      expect(api.listTerminalSessions).toHaveBeenCalledTimes(0)

      // Advancing timers does not produce any API calls.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(api.listTerminalSessions).toHaveBeenCalledTimes(0)

      unsubscribeA()
      unsubscribeB()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(api.listTerminalSessions).toHaveBeenCalledTimes(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("device inventory authority", () => {
  it("republishes when only a device's authority changes", async () => {
    api.listTerminalSessions.mockResolvedValue([descriptor("t1")])
    await refreshTerminalInventory()
    const before = getTerminalInventoryQueryState()
    expect(before.authoritativeDevices).toEqual([])

    transport.listDeviceTerminals.mockResolvedValueOnce({
      descriptors: [],
      authoritative: [3],
    })
    await refreshTerminalInventory()
    const after = getTerminalInventoryQueryState()
    expect(after.descriptors).toBe(before.descriptors)
    expect(after.authoritativeDevices).toEqual([3])
  })

  it("a failing device list does not fail the local inventory", async () => {
    api.listTerminalSessions.mockResolvedValue([descriptor("t1")])
    transport.listDeviceTerminals.mockRejectedValueOnce(new Error("tunnel"))
    await expect(refreshTerminalInventory()).resolves.toHaveLength(1)
    expect(getTerminalInventoryQueryState()).toMatchObject({
      status: "ready",
      authoritativeDevices: [],
    })
  })
})

describe("一台设备卡住时", () => {
  const remote = descriptor("device-t")
  const deviceRead = (descriptors: TerminalDescriptor[]) => ({
    descriptors,
    authoritative: [3],
  })
  const ids = (list: TerminalDescriptor[]) => list.map((d) => d.terminalId)

  /** 先正常读一轮，再让设备那边挂起；返回放行函数。 */
  async function stallDevice() {
    api.listTerminalSessions.mockResolvedValue([descriptor("t1")])
    transport.listDeviceTerminals.mockResolvedValueOnce(deviceRead([remote]))
    await refreshTerminalInventory()
    let release!: (value: ReturnType<typeof deviceRead>) => void
    transport.listDeviceTerminals.mockReturnValue(
      new Promise((resolve) => {
        release = resolve
      })
    )
    return release
  }

  it("本机清单先发布，设备终端沿用上一轮且不作准", async () => {
    const release = await stallDevice()
    api.listTerminalSessions.mockResolvedValue([descriptor("t2")])
    const full = refreshTerminalInventory()

    await vi.waitFor(() =>
      expect(getTerminalInventoryQueryState()).toMatchObject({
        status: "ready",
        authoritativeDevices: [],
      })
    )
    expect(ids(getTerminalInventorySnapshot())).toEqual(["t2", "device-t"])

    release(deviceRead([]))
    expect(ids(await full)).toEqual(["t2"])
    expect(getTerminalInventoryQueryState().authoritativeDevices).toEqual([3])
  })

  it("等待期间的本机变化立即读到，旧的一轮读完也不盖回去", async () => {
    const release = await stallDevice()
    const seen: string[][] = []
    const read = () => {
      const apply = (list: TerminalDescriptor[]) => void seen.push(ids(list))
      void fetchTerminalInventory(apply).then(apply)
    }
    read()
    await vi.waitFor(() => expect(seen).toEqual([["t1", "device-t"]]))

    api.listTerminalSessions.mockResolvedValue([descriptor("t2")])
    rereadInventoryAfterChange(read)
    await vi.waitFor(() =>
      expect(seen[seen.length - 1]).toEqual(["t2", "device-t"])
    )

    release(deviceRead([remote]))
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(3))
    expect(seen.slice(1).every((list) => list[0] === "t2")).toBe(true)
  })
})

describe("terminal://inventory-changed", () => {
  it("同一次变化唤醒几处界面时只读一轮", async () => {
    api.listTerminalSessions.mockResolvedValue([descriptor("t1")])
    const read = () => void fetchTerminalInventory()
    rereadInventoryAfterChange(read)
    rereadInventoryAfterChange(read)
    rereadInventoryAfterChange(read)
    await new Promise((resolve) => setTimeout(resolve))
    expect(api.listTerminalSessions).toHaveBeenCalledTimes(1)
  })

  it("rereads after a change, again when a read was already in flight", async () => {
    api.listTerminalSessions.mockResolvedValue([descriptor("t1")])
    await refreshTerminalInventory()
    const changed = events.get("terminal://inventory-changed")
    expect(changed).toBeDefined()

    // 关闭 t1：清单变化推送后侧栏立即看到
    api.listTerminalSessions.mockResolvedValue([])
    changed!()
    await vi.waitFor(() => expect(getTerminalInventorySnapshot()).toEqual([]))

    // 推送到达时正在读的一轮早于这次变化：读完再读一轮，拿到 t2
    let resolveStale!: (value: TerminalDescriptor[]) => void
    api.listTerminalSessions.mockReturnValueOnce(
      new Promise<TerminalDescriptor[]>((resolve) => {
        resolveStale = resolve
      })
    )
    const stale = refreshTerminalInventory()
    await Promise.resolve()
    api.listTerminalSessions.mockResolvedValue([descriptor("t2")])
    changed!()
    resolveStale([])
    await stale
    await vi.waitFor(() =>
      expect(getTerminalInventorySnapshot().map((d) => d.terminalId)).toEqual([
        "t2",
      ])
    )
  })
})
