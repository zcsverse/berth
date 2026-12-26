import { act, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it } from "vitest"
import enMessages from "@/i18n/messages/en.json"
import type { DeviceStats } from "@/lib/transport/device"
import { useDeviceMetricsStore } from "@/stores/device-metrics-store"
import { usagePair } from "@/components/devices/device-vitals"
import { DeviceCard } from "./device-card"

const GB = 1024 ** 3
const stats = (at: number, over: Partial<DeviceStats> = {}): DeviceStats =>
  ({
    at,
    os: "Ubuntu 24.04",
    cpu: { percent: 18, cores: 12 },
    memory: { used: 6 * GB, total: 16 * GB },
    disks: [{ mount: "/", used: 96 * GB, total: 100 * GB }],
    net: { rx: at * 2048, tx: at * 1024 },
    load: [3, 2, 1],
    ...over,
  }) as DeviceStats

const card = (props: { collapsed?: boolean; offline?: boolean } = {}) =>
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <DeviceCard
        deviceId={1}
        name="peer"
        title="peer"
        offline={props.offline ?? false}
        collapsed={props.collapsed ?? false}
        onToggle={() => {}}
      />
    </NextIntlClientProvider>
  )

beforeEach(() => useDeviceMetricsStore.getState().clear())

const sample = () =>
  act(() => {
    useDeviceMetricsStore.getState().recordSuccess(1, stats(1000))
    useDeviceMetricsStore.getState().recordSuccess(1, stats(2000))
  })

describe("DeviceCard", () => {
  it("draws load around the icon, three rings and the network rate", () => {
    card()
    expect(screen.queryByRole("img", { name: /CPU/ })).toBeNull()
    sample()
    expect(
      screen.getByRole("img", { name: "Load 3.00 · 12 cores" })
    ).toBeTruthy()
    expect(screen.getByRole("img", { name: "CPU 18% · 12 cores" })).toHaveClass(
      "text-metric-cpu"
    )
    expect(
      screen.getByRole("img", { name: "Memory 38% · 6/16 G" })
    ).toHaveClass("text-metric-mem")
    // 快满的硬盘变红
    expect(screen.getByRole("img", { name: /^Disk 96%/ })).toHaveClass(
      "text-destructive"
    )
    expect(screen.getByTitle("Network (per second)")).toHaveTextContent(
      "↑1000 KB↓2.0 MB"
    )
  })

  it("folds into small rings without the rate, and shows neither when offline", () => {
    const { unmount } = card({ collapsed: true })
    sample()
    expect(screen.getByRole("img", { name: /^CPU/ })).toBeTruthy()
    expect(screen.queryByTitle("Network (per second)")).toBeNull()
    unmount()
    card({ offline: true })
    expect(screen.queryByRole("img", { name: /^(CPU|Load)/ })).toBeNull()
  })

  it("leaves out the load ring on systems without load averages", () => {
    card()
    act(() =>
      useDeviceMetricsStore
        .getState()
        .recordSuccess(1, stats(1000, { load: null }))
    )
    expect(screen.queryByRole("img", { name: /^Load/ })).toBeNull()
  })
})

it("writes both amounts in the unit of the total", () => {
  expect(usagePair(512 * 1024 ** 2, 16 * GB)).toBe("0.5/16 G")
  expect(usagePair(204 * GB, 512 * GB)).toBe("204/512 G")
  expect(usagePair(0, 0)).toBe("0/0 B")
})
