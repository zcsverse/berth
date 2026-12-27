import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { launchbar, lineState, dataListeners } = vi.hoisted(() => ({
  dataListeners: new Map<string, () => void>(),
  launchbar: vi.fn(),
  lineState: vi.fn(),
}))
vi.mock("@/lib/transport/launchbar", () => ({ launchbar }))
vi.mock("@/lib/data-watch", () => ({
  PLUGINS_TOPIC: "plugins",
  onDataChanged: (topic: string, listener: () => void) => {
    dataListeners.set(topic, listener)
    return () => dataListeners.delete(topic)
  },
}))
vi.mock("@/lib/transport/device", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  deviceLineState: lineState,
  watchDeviceLines: () => () => {},
}))

import {
  findAgentProfile,
  useAgentProfile,
  useAgentProfiles,
  useAgentProfilesStore,
} from "./use-agent-profiles"

const agentsOf = (device: number | undefined) =>
  device
    ? [{ id: "kiro", name: "Kiro", projectType: "kiro_cli" }]
    : [{ id: "claude", name: "Claude Code", projectType: "claude_code" }]

describe("agent profiles by device", () => {
  beforeEach(() => {
    launchbar.mockReset()
    launchbar.mockImplementation(async (_request, device?: number) => ({
      type: "agents",
      agents: agentsOf(device),
      directory: device ? `/remote${device}/tools` : "/local/tools",
    }))
    lineState.mockReturnValue({ open: true, error: null })
  })
  afterEach(() => {
    useAgentProfilesStore.setState({ byDevice: {} })
  })

  it("finds by tool id first, then by projectType", () => {
    const agents = [
      { id: "a", name: "A", projectType: "b" },
      { id: "b", name: "B", projectType: "c" },
    ]
    expect(findAgentProfile(agents, "b")?.name).toBe("B")
    expect(findAgentProfile(agents, "c")?.name).toBe("B")
    expect(findAgentProfile(agents, null)).toBeUndefined()
  })

  it("rereads this device's tools when the Hub changed its plugins", async () => {
    const local = renderHook(() => useAgentProfiles(0))
    await waitFor(() => expect(local.result.current.fresh).toBe(true))
    launchbar.mockResolvedValue({
      type: "agents",
      agents: [{ id: "pi", name: "Pi", projectType: "pi" }],
      directory: "/local/tools",
    })
    act(() => dataListeners.get("plugins")!())
    await waitFor(() =>
      expect(local.result.current.agents.map((a) => a.id)).toEqual(["pi"])
    )
  })

  it("reads each device's own tools, once for every hook on that device", async () => {
    const local = renderHook(() => useAgentProfiles(0))
    const remote = renderHook(() => useAgentProfiles(3))
    const icon = renderHook(() => useAgentProfile(3, "kiro_cli"))

    await waitFor(() => expect(remote.result.current.fresh).toBe(true))
    await waitFor(() => expect(local.result.current.fresh).toBe(true))
    expect(remote.result.current.agents.map((a) => a.id)).toEqual(["kiro"])
    expect(local.result.current.agents.map((a) => a.id)).toEqual(["claude"])
    expect(icon.result.current?.id).toBe("kiro")
    expect(
      launchbar.mock.calls.filter(([, device]) => device === 3)
    ).toHaveLength(1)
    expect(
      launchbar.mock.calls.filter(([, device]) => device === 0)
    ).toHaveLength(1)
    local.unmount()
    remote.unmount()
    icon.unmount()
  })

  it("refreshes known devices on focus and drops deleted ones", async () => {
    const view = renderHook(() => useAgentProfiles(0))
    await waitFor(() => expect(view.result.current.fresh).toBe(true))
    act(() => {
      useAgentProfilesStore.setState((state) => ({
        byDevice: {
          ...state.byDevice,
          3: state.byDevice[0],
          5: state.byDevice[0],
        },
      }))
    })
    lineState.mockImplementation((device: number) =>
      device === 5 ? null : { open: true, error: null }
    )
    launchbar.mockClear()

    act(() => {
      window.dispatchEvent(new Event("focus"))
    })

    await waitFor(() =>
      expect(useAgentProfilesStore.getState().byDevice[3]?.agents[0]?.id).toBe(
        "kiro"
      )
    )
    expect(useAgentProfilesStore.getState().byDevice[5]).toBeUndefined()
    expect(launchbar.mock.calls.map(([, device]) => device).sort()).toEqual([
      0, 3,
    ])
    view.unmount()
  })

  it("keeps the newest answer when an older request returns later", async () => {
    let resolveOld: (value: unknown) => void = () => {}
    launchbar.mockImplementationOnce(
      () => new Promise((resolve) => (resolveOld = resolve))
    )
    const { reload } = useAgentProfilesStore.getState()
    const old = reload(3)
    await reload(3)
    resolveOld({
      type: "agents",
      agents: [{ id: "stale", name: "Stale" }],
      directory: null,
    })
    await old
    expect(useAgentProfilesStore.getState().byDevice[3]?.agents[0]?.id).toBe(
      "kiro"
    )
  })
})
