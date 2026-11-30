import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/transport/device", () => ({
  deviceStats: vi.fn(),
  deviceLineState: vi.fn(),
}))
vi.mock("@/lib/api", () => ({
  getHomeDirectory: vi.fn(),
  openFolderInWorkspace: vi.fn(),
}))
vi.mock("@/lib/platform", () => ({ openFileDialog: vi.fn() }))
vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: { getState: () => ({ folders: [] }) },
}))
vi.mock("@/lib/devices", () => ({
  addDevice: vi.fn(),
  checkDevice: vi.fn(),
  deviceCandidates: vi.fn(),
  deviceNode: vi.fn(),
  deviceRequest: vi.fn(),
  ensureSshKey: vi.fn(),
  removeDevice: vi.fn(),
  showDeviceProject: vi.fn(),
  notifyDevicesChanged: vi.fn(),
  useDevicesPanelStore: { getState: () => ({ selected: null }) },
  useDeviceSnapshotStore: {
    getState: () => ({
      devices: [],
      local: null,
      statusOf: () => ({ state: "offline", message: null, keyMissing: false }),
      recheck: vi.fn(),
    }),
  },
}))
vi.mock("@/lib/terminal/create-and-open-primary-terminal", () => ({
  createAndOpenPrimaryTerminal: vi.fn(),
}))
vi.mock("@/lib/updater", () => ({ getCurrentAppVersion: vi.fn() }))
vi.mock("@/lib/app-error", () => ({
  toErrorMessage: (error: unknown) => String(error),
}))

import { deviceStats } from "@/lib/transport/device"
import { handleDevicesCall } from "./plugin-devices"

const stats = vi.mocked(deviceStats)

describe("devices.stats", () => {
  beforeEach(() => {
    stats.mockReset()
  })

  it("forwards the device id and returns the snapshot", async () => {
    const snapshot = { at: 1, cpu: { percent: 1, cores: 2 } }
    stats.mockResolvedValue(snapshot as never)
    await expect(handleDevicesCall("devices.stats", { id: 3 })).resolves.toBe(
      snapshot
    )
    expect(stats).toHaveBeenCalledWith(3)
  })

  it("passes error codes through", async () => {
    stats.mockRejectedValue(new Error("device.berthOutdated"))
    await expect(handleDevicesCall("devices.stats", { id: 0 })).rejects.toThrow(
      "device.berthOutdated"
    )
    stats.mockRejectedValue(new Error("device.noBerth"))
    await expect(handleDevicesCall("devices.stats", { id: 4 })).rejects.toThrow(
      "device.noBerth"
    )
  })
})
