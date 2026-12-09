import { beforeEach, describe, expect, it, vi } from "vitest"

const runtimeBridgeOperationMock = vi.fn()

vi.mock("@/lib/runtime-bridge", () => ({
  runtimeBridgeOperation: (...args: unknown[]) =>
    runtimeBridgeOperationMock(...args),
}))

import { meshJoin, meshLeave, meshStatus, meshSync } from "@/lib/devices"

describe("devices mesh operations", () => {
  beforeEach(() => {
    runtimeBridgeOperationMock.mockReset()
  })

  it("fetches meshStatus via device.meshStatus", async () => {
    runtimeBridgeOperationMock.mockResolvedValueOnce({
      ok: true,
      result: {
        joined: true,
        nodeId: "node-a",
        deviceName: "mac-mini",
        hubUrl: "https://hub.example.com:7443",
        relayUrl: "https://relay.example.com",
        peers: [],
      },
    })

    const res = await meshStatus()
    expect(runtimeBridgeOperationMock).toHaveBeenCalledWith({
      method: "device.meshStatus",
      params: undefined,
    })
    expect(res.joined).toBe(true)
    expect(res.hubUrl).toBe("https://hub.example.com:7443")
  })

  it("joins mesh via device.meshJoin and trims optional name", async () => {
    runtimeBridgeOperationMock.mockResolvedValueOnce({
      ok: true,
      result: {
        joined: true,
        nodeId: "node-a",
        deviceName: "studio",
        hubUrl: "https://hub.example.com:7443",
        relayUrl: "https://relay.example.com",
        added: 1,
        updated: 0,
        peers: [],
      },
    })

    const res = await meshJoin(
      "https://hub.example.com:7443",
      "bht_token",
      "  studio  "
    )
    expect(runtimeBridgeOperationMock).toHaveBeenCalledWith({
      method: "device.meshJoin",
      params: {
        hubUrl: "https://hub.example.com:7443",
        token: "bht_token",
        name: "studio",
      },
    })
    expect(res.added).toBe(1)
  })

  it("syncs and leaves mesh via device.meshSync and device.meshLeave", async () => {
    runtimeBridgeOperationMock
      .mockResolvedValueOnce({
        ok: true,
        result: { added: 2, updated: 0, peers: [] },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: { joined: false },
      })

    const synced = await meshSync()
    expect(synced.added).toBe(2)
    expect(runtimeBridgeOperationMock).toHaveBeenNthCalledWith(1, {
      method: "device.meshSync",
      params: undefined,
    })

    const left = await meshLeave()
    expect(left.joined).toBe(false)
    expect(runtimeBridgeOperationMock).toHaveBeenNthCalledWith(2, {
      method: "device.meshLeave",
      params: undefined,
    })
  })

  it("propagates bridge errors", async () => {
    runtimeBridgeOperationMock.mockResolvedValueOnce({
      ok: false,
      error: { message: "invalid or revoked join token" },
    })

    await expect(
      meshJoin("https://hub.example.com:7443", "bad-token")
    ).rejects.toThrow("invalid or revoked join token")
  })
})
