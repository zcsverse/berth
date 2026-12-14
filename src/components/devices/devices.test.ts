import { beforeEach, describe, expect, it } from "vitest"
import { activeMeshPath, useDevicesPanelStore } from "@/lib/devices"
import { DEVICES_TAB_ID } from "@/lib/files/file-workspace-tab"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { openDevicesPanel } from "./devices"

describe("openDevicesPanel", () => {
  beforeEach(() => {
    useDevicesPanelStore.setState({ selected: null })
    useWorkspaceFileStore.getState().setFileTabs([])
    useWorkspaceFileStore.getState().setActiveFileTabId(null)
  })

  it("opens the built-in devices overview tab and selects the target device", () => {
    openDevicesPanel(3)

    expect(useDevicesPanelStore.getState().selected).toBe(3)
    expect(
      useWorkspaceFileStore
        .getState()
        .fileTabs.some((tab) => tab.id === DEVICES_TAB_ID)
    ).toBe(true)
    expect(useWorkspaceFileStore.getState().activeFileTabId).toBe(
      DEVICES_TAB_ID
    )
  })
})

describe("activeMeshPath", () => {
  it("follows the selected path while connected and clears it on reconnect", () => {
    const status = { state: "online", transport: "mesh" } as const
    expect(activeMeshPath({ ...status, mesh_path: "relay" })).toBe("relay")
    expect(
      activeMeshPath({
        ...status,
        state: "degraded",
        rtt_ms: 800,
        mesh_path: "direct",
      })
    ).toBe("direct")
    expect(activeMeshPath({ state: "connecting", attempt: 1 })).toBeUndefined()
    expect(activeMeshPath(status)).toBeUndefined()
    expect(
      activeMeshPath({ ...status, transport: "ssh", mesh_path: "direct" })
    ).toBeUndefined()
  })
})
