import { beforeEach, describe, expect, it } from "vitest"
import {
  activeMeshPath,
  useDevicesPanelStore,
  useDeviceSnapshotStore,
} from "@/lib/devices"
import { DEVICES_TAB_ID } from "@/lib/files/file-workspace-tab"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { openDevicePage } from "./device-actions"

describe("openDevicePage", () => {
  beforeEach(() => {
    useDevicesPanelStore.setState({ selected: null })
    useWorkspaceFileStore.getState().setFileTabs([])
    useWorkspaceFileStore.getState().setActiveFileTabId(null)
  })

  it("shows every device in one tab named after the device", () => {
    useDeviceSnapshotStore.setState({
      devices: [
        { id: 3, name: "nas", target: "nas", localDir: "", shown: [] },
        { id: 4, name: "mini", target: "mini", localDir: "", shown: [] },
      ],
    })
    openDevicePage(4)
    openDevicePage(3)

    expect(useDevicesPanelStore.getState().selected).toBe(3)
    expect(
      useWorkspaceFileStore
        .getState()
        .fileTabs.map((tab) => [tab.id, tab.title])
    ).toEqual([[DEVICES_TAB_ID, "nas"]])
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
