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
import type { TerminalTab } from "@/lib/workspace/primary-tabs"
import { useTabStore } from "@/stores/tab-store"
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
vi.mock("@/components/terminal/terminal-view", () => ({
  TerminalView: ({ terminalId }: { terminalId: string }) => (
    <div data-testid="terminal">{terminalId}</div>
  ),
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

const terminal = (
  id: string,
  patch: Partial<TerminalTab> = {}
): TerminalTab => ({
  kind: "terminal",
  id: `terminal:${id}`,
  terminalId: id,
  backendInstanceId: "b",
  folderId: null,
  launchSource: { kind: "shell" },
  agentType: null,
  title: id,
  initialCwd: "/home/me",
  shell: "bash",
  detachedFolderLabel: null,
  detachedFolderPath: null,
  isPinned: false,
  ...patch,
})

const manage = () =>
  fireEvent.click(screen.getByRole("button", { name: "Manage" }))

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
  useTabStore.setState({ tabs: [] })
  useDevicesPanelStore.setState({
    terminals: {},
    maximized: false,
    monitorHeight: null,
  })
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
    expect(screen.queryByRole("button", { name: "Manage" })).toBeNull()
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
    // 离线才需要重连，也开不了新终端
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull()
  })

  it("只列这台设备没有项目、没钉住的终端；SSH 终端按起始目录认", () => {
    useTabStore.setState({
      tabs: [
        terminal("local"),
        terminal("ssh", { initialCwd: "/remote/3" }),
        terminal("berth-device://3#node"),
        terminal("berth-device://4#other"),
        terminal("berth-device://3#pinned", { isPinned: true }),
        terminal("berth-device://3#project", { folderId: -3_000_001 }),
      ],
    })
    show(device({ localDir: "/remote/3" }))
    const tabs = screen
      .getAllByRole("button", { name: /^Close terminal tab · / })
      .map((item) => item.getAttribute("aria-label")?.split(" · ")[1])
    expect(tabs).toEqual(["ssh", "berth-device://3#node"])

    fireEvent.click(screen.getByRole("button", { name: "ssh" }))
    expect(screen.getByTestId("terminal").textContent).toBe("ssh")
  })

  it("掉线时终端还在，只是不能新开", () => {
    useTabStore.setState({ tabs: [terminal("berth-device://3#node")] })
    show(device({}))
    expect(screen.getByRole("button", { name: "Open terminal" })).toBeTruthy()
    act(() =>
      useDeviceSnapshotStore.setState({
        statusOf: () => ({
          state: "offline",
          message: null,
          keyMissing: false,
        }),
      })
    )
    expect(screen.getByTestId("terminal")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull()
  })

  it("放大终端收起监控，再点还原", () => {
    useTabStore.setState({ tabs: [terminal("berth-device://3#node")] })
    show(device({}))
    expect(screen.getByRole("separator")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Maximize terminal" }))
    expect(screen.queryByRole("separator")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Restore terminal" }))
    expect(screen.getByRole("separator")).toBeTruthy()
  })

  it("只改一块：流量的保存不动探测目标与信息", async () => {
    const saved = {
      meta: { note: "main" },
      monitors: [{ id: "a", name: "A", host: "a.com", port: 443 }],
    }
    replies["device.probeConfigGet"] = saved
    show(device({}))
    manage()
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
    manage()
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
    manage()
    const remove = screen.getByRole("button", { name: "Remove" })
    await act(async () => fireEvent.click(remove))
    expect(confirmDialog).toHaveBeenCalledWith("Remove “nas”?")
    expect(sent("device.remove")).toHaveLength(0)

    confirmDialog.mockResolvedValueOnce(true)
    await act(async () => fireEvent.click(remove))
    expect(sent("device.remove")[0]?.params).toEqual({ id: 3 })
  })
})
