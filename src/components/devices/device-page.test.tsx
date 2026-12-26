import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import {
  useDevicesPanelStore,
  useDeviceSnapshotStore,
  type Device,
} from "@/lib/devices"
import { DevicePage } from "./device-page"

const { calls, replies, confirmDialog } = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; params?: Record<string, unknown> }>,
  replies: {} as Record<string, unknown>,
  confirmDialog: vi.fn(async () => false),
}))

vi.mock("@/lib/runtime-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runtime-bridge")>()),
  runtimeBridgeOperation: async (request: (typeof calls)[number]) => {
    calls.push(request)
    return { ok: true, result: replies[request.method] ?? null }
  },
}))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  confirmDialog,
  subscribe: async () => () => {},
}))
vi.mock("./use-device-polling", () => ({
  useDevicePolling: () => {},
  pollDevicesNow: () => {},
}))

const device = (patch: Partial<Device>): Device => ({
  id: 3,
  name: "nas",
  target: "dev@nas",
  localDir: "",
  shown: [],
  node: { berth: "berth", status: null },
  ...patch,
})

const sent = (method: string) => calls.filter((call) => call.method === method)

function show(item: Device) {
  useDeviceSnapshotStore.setState({
    devices: [item],
    statusOf: () => ({ state: "online", message: null, keyMissing: false }),
    meshController: false,
  })
  useDevicesPanelStore.setState({ selected: item.id })
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <DevicePage />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  calls.length = 0
  for (const key of Object.keys(replies)) delete replies[key]
  confirmDialog.mockClear()
})
afterEach(cleanup)

describe("DevicePage", () => {
  it("没有权限的设备只能看：不出现编辑、终端与管理", async () => {
    replies["device.probeHistory"] = {
      at: Date.now(),
      hours: 24,
      monitors: [
        {
          id: "a",
          name: "Telecom",
          host: "h",
          port: 443,
          lossPercent: 0,
          sampleCount: 1,
          samples: [{ at: Date.now(), rttMs: 38 }],
        },
      ],
    }
    show(device({ target: "mesh://node" }))
    expect(await screen.findByText("Telecom")).toBeTruthy()
    expect(screen.getByText("38 ms")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /^Edit/ })).toBeNull()
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull()
    expect(screen.queryByText("Berth service")).toBeNull()
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy()
  })

  it("所有设备的状态同时在页面上，点一台换成它的详情", () => {
    const nas = device({})
    const vps = device({ id: 4, name: "vps", target: "dev@vps" })
    show(nas)
    act(() =>
      useDeviceSnapshotStore.setState({
        devices: [nas, vps],
        statusOf: (item) => ({
          state: item.id === 4 ? "offline" : "online",
          message: null,
          keyMissing: false,
        }),
      })
    )
    const tile = screen.getByRole("button", { name: /vps.*Offline/ })
    expect(screen.getByRole("button", { current: true }).textContent).toContain(
      "nas"
    )
    fireEvent.click(tile)
    expect(tile.getAttribute("aria-current")).toBe("true")
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("vps")
  })

  it("只改一块：流量的保存不动探测目标与信息", async () => {
    const saved = {
      meta: { note: "main" },
      monitors: [{ id: "a", name: "A", host: "a.com", port: 443 }],
    }
    replies["device.probeConfigGet"] = saved
    show(device({}))
    fireEvent.click(
      screen.getByRole("button", { name: "Edit · Traffic this month" })
    )
    fireEvent.change(screen.getByLabelText("Monthly limit"), {
      target: { value: "2" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(sent("device.probeConfigSet")[0]?.params).toEqual({
        deviceId: 3,
        config: {
          ...saved,
          traffic: { limitBytes: 2 * 1024 ** 3, resetDay: 1, mode: "both" },
        },
      })
    )
    // 保存成功后表单收起
    await waitFor(() =>
      expect(screen.queryByLabelText("Monthly limit")).toBeNull()
    )
  })

  it("用到全部设备：先存这台，再加到全部", async () => {
    show(device({}))
    fireEvent.click(
      screen.getByRole("button", { name: "Edit · Network latency" })
    )
    fireEvent.click(screen.getByRole("button", { name: "CN 3-ISP" }))
    fireEvent.click(screen.getByRole("button", { name: "Use on all devices" }))
    await waitFor(() =>
      expect(sent("device.probeApplyTemplate")).toHaveLength(1)
    )
    const { monitors } = sent("device.probeApplyTemplate")[0].params as {
      monitors: Array<{ host: string }>
    }
    // 空白行不保存
    expect(monitors.map((item) => item.host)).toEqual([
      "www.chinatelecom.com.cn",
      "www.chinaunicom.com.cn",
      "www.10086.cn",
    ])
    const order = calls.map((call) => call.method)
    expect(order.indexOf("device.probeConfigSet")).toBeLessThan(
      order.indexOf("device.probeApplyTemplate")
    )
  })

  it("移除设备要先确认", async () => {
    show(device({}))
    const remove = screen.getByRole("button", { name: "Remove" })
    await act(async () => fireEvent.click(remove))
    expect(confirmDialog).toHaveBeenCalledWith("Remove “nas”?")
    expect(sent("device.remove")).toHaveLength(0)

    confirmDialog.mockResolvedValueOnce(true)
    await act(async () => fireEvent.click(remove))
    expect(sent("device.remove")[0]?.params).toEqual({ id: 3 })
  })
})
