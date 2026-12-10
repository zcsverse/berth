import { beforeEach, describe, expect, it, vi } from "vitest"

const { launchbar } = vi.hoisted(() => ({ launchbar: vi.fn() }))
vi.mock("@/lib/transport/launchbar", () => ({ launchbar }))

import { clearAgentIconCache, fetchAgentIcon } from "./agent-profile-icon"

describe("fetchAgentIcon", () => {
  beforeEach(() => {
    clearAgentIconCache()
    launchbar.mockReset()
  })

  it("shares one IPC call across concurrent requests for the same agent", async () => {
    launchbar.mockResolvedValue({ type: "icon", dataUrl: "data:x" })
    const results = await Promise.all([
      fetchAgentIcon("pi", 0),
      fetchAgentIcon("pi", 0),
      fetchAgentIcon("pi", 0),
    ])
    expect(results).toEqual(["data:x", "data:x", "data:x"])
    expect(launchbar).toHaveBeenCalledTimes(1)
    await fetchAgentIcon("pi", 0)
    expect(launchbar).toHaveBeenCalledTimes(1)
  })

  it("does not cache failures", async () => {
    launchbar.mockRejectedValueOnce(new Error("boom"))
    expect(await fetchAgentIcon("pi", 0)).toBeNull()
    launchbar.mockResolvedValueOnce({ type: "icon", dataUrl: "data:y" })
    expect(await fetchAgentIcon("pi", 0)).toBe("data:y")
    expect(launchbar).toHaveBeenCalledTimes(2)
  })
  it("reads a remote device's icon from that device, cached separately", async () => {
    launchbar.mockImplementation(async (_request, device) => ({
      type: "icon",
      dataUrl: device ? `data:remote${device}` : "data:local",
    }))
    expect(await fetchAgentIcon("pi", 3)).toBe("data:remote3")
    expect(launchbar).toHaveBeenLastCalledWith(
      { type: "load_icon", agent: "pi" },
      3
    )
    expect(await fetchAgentIcon("pi", 0)).toBe("data:local")
    expect(await fetchAgentIcon("pi", 3)).toBe("data:remote3")
    expect(launchbar).toHaveBeenCalledTimes(2)
  })
})
