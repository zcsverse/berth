import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useDeviceMetricsStore } from "@/stores/device-metrics-store"
import {
  backoffDelayMs,
  createDevicePoller,
  NORMAL_POLL_MS,
} from "./device-poller"

describe("device-poller", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useDeviceMetricsStore.getState().clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("computes exponential backoff capped at 60s", () => {
    expect(backoffDelayMs(0)).toBe(NORMAL_POLL_MS)
    expect(backoffDelayMs(1)).toBe(5_000)
    expect(backoffDelayMs(2)).toBe(15_000)
    expect(backoffDelayMs(3)).toBe(30_000)
    expect(backoffDelayMs(4)).toBe(60_000)
    expect(backoffDelayMs(9)).toBe(60_000)
  })

  it("isolates failing devices with backoff without blocking healthy ones", async () => {
    const calls: number[] = []
    const poller = createDevicePoller({
      fetchOne: async (id) => {
        calls.push(id)
        if (id === 1) throw new Error("offline")
        return { ok: true }
      },
      onSuccess: () => {},
      onError: () => {},
    })
    poller.setIds([0, 1])

    // 首次启动：0 和 1 各调一次
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual([0, 1])

    // 3s 后：健康设备 0 再次拉取，故障设备 1 仍在 5s 退避内
    await vi.advanceTimersByTimeAsync(3_000)
    expect(calls.filter((x) => x === 0)).toHaveLength(2)
    expect(calls.filter((x) => x === 1)).toHaveLength(1)

    // 再过 2s（共 5s）：故障设备 1 第二次尝试并再次失败，下一次退避为 15s
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls.filter((x) => x === 1)).toHaveLength(2)

    // 再过 10s（共 15s）：故障设备 1 仍未到期，但健康设备 0 继续正常刷新
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls.filter((x) => x === 1)).toHaveLength(2)
    expect(calls.filter((x) => x === 0).length).toBeGreaterThanOrEqual(5)

    // 再过 5s（距离上次失败满 15s）：故障设备 1 第三次尝试
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls.filter((x) => x === 1)).toHaveLength(3)

    // 手动 triggerNow(1) 立即重置退避并拉取
    poller.triggerNow(1)
    await Promise.resolve()
    expect(calls.filter((x) => x === 1)).toHaveLength(4)

    poller.dispose()
  })

  it("pauses polling when hidden and resumes immediately when visible", async () => {
    let count = 0
    const poller = createDevicePoller({
      fetchOne: async () => {
        count += 1
        return count
      },
      onSuccess: () => {},
      onError: () => {},
    })
    poller.setIds([0])

    await Promise.resolve()
    expect(count).toBe(1)

    poller.setPaused(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(count).toBe(1)

    poller.setPaused(false)
    await Promise.resolve()
    expect(count).toBe(2)

    poller.dispose()
  })

  it("retains last snapshot on error and cleans up on remove in store", () => {
    const store = useDeviceMetricsStore.getState()
    store.recordSuccess(
      2,
      {
        at: 1000,
        host: "gpu-01",
        os: "linux",
        arch: "x86_64",
        uptime: 100,
        cpu: { percent: 45, cores: 16 },
        load: [1.2, 1.0, 0.8],
        memory: { used: 8_000_000_000, total: 32_000_000_000 },
        swap: { used: 0, total: 0 },
        disks: [],
        net: { rx: 1000, tx: 2000 },
      },
      10_000
    )

    store.recordError(2, "device.timeout")
    const entry = useDeviceMetricsStore.getState().byId[2]
    expect(entry.stats?.host).toBe("gpu-01")
    expect(entry.lastOkAt).toBe(10_000)
    expect(entry.error).toBe("device.timeout")
    expect(entry.history).toHaveLength(1)

    store.remove(2)
    expect(useDeviceMetricsStore.getState().byId[2]).toBeUndefined()
  })
})
