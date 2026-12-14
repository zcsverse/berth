import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { meshStatus, type MeshStatus } from "@/lib/devices"
import { useMeshPanel } from "./use-mesh-panel"

vi.mock("@/lib/devices", () => ({ meshStatus: vi.fn() }))

const joined: MeshStatus = {
  joined: true,
  nodeId: "local",
  deviceName: "desktop",
  hubUrl: "https://hub.example.com",
  relayUrl: null,
  peers: [],
}

describe("组网面板", () => {
  beforeEach(() => {
    vi.mocked(meshStatus).mockReset()
  })

  it("Hub 不可达时保留成员身份，重试恢复后清除故障状态", async () => {
    vi.mocked(meshStatus)
      .mockResolvedValueOnce({ ...joined, hubError: "offline" })
      .mockResolvedValueOnce(joined)
    const { result } = renderHook(() => useMeshPanel(true, false))
    await waitFor(() => expect(result.current.info?.hubError).toBe("offline"))
    expect(result.current.info?.joined).toBe(true)
    act(result.current.refresh)
    await waitFor(() => expect(result.current.info).toEqual(joined))
  })

  it("读取异常不能显示为未入网", async () => {
    vi.mocked(meshStatus).mockRejectedValueOnce(new Error("read failed"))
    const { result } = renderHook(() => useMeshPanel(true, false))
    await waitFor(() => expect(result.current.error).toBeTruthy())
    expect(result.current.info).toBeNull()
  })

  it("操作后重读实际状态，忽略之前迟到的响应", async () => {
    let resolve!: (status: MeshStatus) => void
    vi.mocked(meshStatus)
      .mockReturnValueOnce(
        new Promise<MeshStatus>((done) => {
          resolve = done
        })
      )
      .mockResolvedValueOnce(joined)
    const { result, rerender } = renderHook(
      (busy: boolean) => useMeshPanel(true, busy),
      { initialProps: false }
    )
    rerender(true)
    rerender(false)
    await waitFor(() => expect(result.current.info).toEqual(joined))
    await act(async () => resolve({ ...joined, joined: false }))
    expect(result.current.info?.joined).toBe(true)
  })
})
