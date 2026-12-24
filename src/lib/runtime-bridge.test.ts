import { beforeEach, describe, expect, it, vi } from "vitest"

const call = vi.fn()

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call }),
}))

import { runtimeBridgeOperation } from "./runtime-bridge"

describe("runtime bridge", () => {
  beforeEach(() => {
    call.mockReset()
  })

  it("returns a failed response instead of rejecting when the command fails", async () => {
    call.mockRejectedValue({
      code: "database_error",
      message: "Database operation failed",
      detail: "migration error: Folder 77 not found",
    })

    await expect(
      runtimeBridgeOperation({ method: "knowledge.snapshot", folderId: 77 })
    ).resolves.toEqual({
      ok: false,
      error: {
        kind: "database_error",
        message: "migration error: Folder 77 not found",
        method: "knowledge.snapshot",
      },
    })
  })

  it("wraps the operation payload under the host command argument name", async () => {
    call.mockResolvedValue({ ok: true, result: {}, meta: {} })

    await runtimeBridgeOperation({
      method: "knowledge.snapshot",
      params: { includeTasks: true },
      folderId: 3,
      timeoutMs: 30_000,
    })

    expect(call).toHaveBeenCalledWith(
      "runtime_bridge_operation",
      {
        args: {
          method: "knowledge.snapshot",
          params: { includeTasks: true },
          folderId: 3,
          timeoutMs: 30_000,
        },
      },
      { device: undefined }
    )
  })
})
