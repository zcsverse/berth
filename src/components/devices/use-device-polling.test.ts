import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { NORMAL_POLL_MS, REMOTE_POLL_MS } from "./device-poller"
import { useDevicePolling } from "./use-device-polling"

const deviceStats = vi.hoisted(() =>
  vi.fn<(id: number) => Promise<null>>(async () => null)
)
vi.mock("@/lib/transport/device", () => ({ deviceStats }))
vi.mock("@/lib/transport/detect", () => ({ isRemoteBrowser: () => false }))
vi.mock("@/stores/device-metrics-store", () => ({
  useDeviceMetricsStore: {
    getState: () => ({ recordSuccess: () => {}, recordError: () => {} }),
  },
}))

beforeEach(() => {
  vi.useFakeTimers()
  deviceStats.mockClear()
})
afterEach(() => vi.useRealTimers())

const count = (id: number) =>
  deviceStats.mock.calls.filter(([called]) => called === id).length

it("samples each device once for every surface showing it, and stops with the last one", async () => {
  const sidebar = renderHook(() => useDevicePolling([0, 1]))
  const page = renderHook(() => useDevicePolling([1]))
  await vi.advanceTimersByTimeAsync(0)
  expect([count(0), count(1)]).toEqual([1, 1])

  // 本机采得密，别的设备慢一些
  await vi.advanceTimersByTimeAsync(NORMAL_POLL_MS)
  expect([count(0), count(1)]).toEqual([2, 1])
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS - NORMAL_POLL_MS)
  expect(count(1)).toBe(2)

  sidebar.unmount()
  await vi.advanceTimersByTimeAsync(0)
  const local = count(0)
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS)
  expect(count(0)).toBe(local)
  expect(count(1)).toBeGreaterThan(2)

  page.unmount()
  const total = deviceStats.mock.calls.length
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS * 3)
  expect(deviceStats).toHaveBeenCalledTimes(total)
})

it("a device coming and going does not resample the others", async () => {
  const page = renderHook(({ ids }) => useDevicePolling(ids), {
    initialProps: { ids: [0, 1, 2] },
  })
  await vi.advanceTimersByTimeAsync(0)
  for (const ids of [
    [0, 1],
    [0, 1, 2],
    [0, 1],
    [0, 1, 2],
  ]) {
    page.rerender({ ids })
    await vi.advanceTimersByTimeAsync(0)
  }
  expect([count(0), count(1), count(2)]).toEqual([1, 1, 3])
  // 还在的照原来的节奏
  await vi.advanceTimersByTimeAsync(NORMAL_POLL_MS)
  expect(count(0)).toBe(2)
  page.unmount()
})
