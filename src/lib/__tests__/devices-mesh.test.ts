import { beforeEach, describe, expect, it, vi } from "vitest"

const runtimeBridgeOperationMock = vi.fn()

vi.mock("@/lib/runtime-bridge", () => ({
  runtimeBridgeOperation: (...args: unknown[]) =>
    runtimeBridgeOperationMock(...args),
}))

import {
  canOperateDevice,
  meshJoin,
  meshLeave,
  meshStatus,
  meshSync,
  useDeviceSnapshotStore,
  type Device,
} from "@/lib/devices"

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

describe("组网操作权限", () => {
  const mesh: Device = {
    id: 1,
    name: "node",
    target: "mesh://node-a",
    localDir: "",
    shown: [],
  }
  const ssh = { ...mesh, target: "user@host" }
  const controller = () => useDeviceSnapshotStore.getState().meshController

  beforeEach(() => {
    runtimeBridgeOperationMock.mockReset()
    useDeviceSnapshotStore.setState({ meshController: null })
  })

  it("只有 Hub 明确授权的管理端能操作 Mesh，SSH 不受影响", () => {
    for (const role of [true, false, null]) {
      expect(canOperateDevice(mesh, role)).toBe(role === true)
      expect(canOperateDevice(ssh, role)).toBe(true)
    }
  })

  it("旧 Hub 未返回角色、Hub 失联、未入网时都不沿用之前的授权", async () => {
    for (const result of [
      { joined: true },
      { joined: true, controller: true, hubError: "offline" },
      { joined: false, controller: true },
    ]) {
      useDeviceSnapshotStore.setState({ meshController: true })
      runtimeBridgeOperationMock.mockResolvedValueOnce({ ok: true, result })
      await meshStatus()
      expect(controller()).toBeNull()
    }
  })

  it("查询失败或退网后，迟到的旧授权不能重新启用操作入口", async () => {
    for (const leave of [true, false]) {
      const granted = { ok: true, result: { joined: true, controller: true } }
      runtimeBridgeOperationMock.mockResolvedValueOnce(granted)
      await meshStatus()
      expect(controller()).toBe(true)
      let resolve!: (value: typeof granted) => void
      runtimeBridgeOperationMock.mockReturnValueOnce(
        new Promise<typeof granted>((done) => {
          resolve = done
        })
      )
      const pending = meshStatus()
      if (leave) {
        runtimeBridgeOperationMock.mockResolvedValueOnce({
          ok: true,
          result: { joined: false },
        })
        await meshLeave()
        expect(controller()).toBeNull()
      } else {
        runtimeBridgeOperationMock.mockRejectedValueOnce(new Error("offline"))
        await expect(meshStatus()).rejects.toThrow("offline")
        expect(controller()).toBeNull()
      }
      resolve(granted)
      await pending
      expect(controller()).toBeNull()
    }
  })
})
