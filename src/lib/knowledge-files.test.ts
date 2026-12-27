import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  findKnowledgeFileUri,
  KnowledgeFileDeviceUnknown,
  parseKnowledgeFileUri,
  resolveKnowledgeFile,
} from "./knowledge-files"

const { call, listDevices, pullDeviceFile } = vi.hoisted(() => ({
  call: vi.fn(),
  listDevices: vi.fn(),
  pullDeviceFile: vi.fn(),
}))
vi.mock("@/lib/transport", () => ({ getTransport: () => ({ call }) }))
vi.mock("@/lib/devices", () => ({
  localDevice: async () => ({ nodeId: "me", knowledgeFiles: "/files/" }),
  listDevices,
  pullDeviceFile,
}))

describe("parseKnowledgeFileUri", () => {
  it("解析设备、相对路径与页码", () => {
    expect(
      parseKnowledgeFileUri(
        "berth://file/abc123/%E8%AE%BA%E6%96%87/a%20b.pdf#page=3"
      )
    ).toEqual({ nodeId: "abc123", path: "论文/a b.pdf", page: 3 })
    expect(parseKnowledgeFileUri("berth://file/abc/x.md")).toEqual({
      nodeId: "abc",
      path: "x.md",
      page: null,
    })
  })

  it("拒绝越界路径和其他链接", () => {
    expect(parseKnowledgeFileUri("berth://file/abc/../secret")).toBeNull()
    expect(parseKnowledgeFileUri("berth://file/abc//x")).toBeNull()
    expect(parseKnowledgeFileUri("berth://path/x.md")).toBeNull()
    expect(parseKnowledgeFileUri("https://example.com/x.pdf")).toBeNull()
  })
})

describe("findKnowledgeFileUri", () => {
  it("取正文里第一个原件链接", () => {
    const uri = "berth://file/abc/%E6%9D%A5%E6%BA%90/x%20%282%29.pdf#page=3"
    expect(
      findKnowledgeFileUri(`原件：[x.pdf](${uri})\n\n来源：<https://a.b/x.pdf>`)
    ).toBe(uri)
    expect(findKnowledgeFileUri("见 <berth://file/abc/a.pdf>")).toBe(
      "berth://file/abc/a.pdf"
    )
  })

  it("没有原件链接返回 null", () => {
    expect(findKnowledgeFileUri("来源：<https://a.b/x.pdf>")).toBeNull()
  })
})

describe("resolveKnowledgeFile", () => {
  const ref = { nodeId: "a".repeat(64), path: "x/a.pdf", page: null }
  beforeEach(() => {
    vi.clearAllMocks()
    listDevices.mockResolvedValue([
      { id: 7, name: "mac", target: `mesh://${ref.nodeId}` },
    ])
  })

  it("本机的直接打开，别的先从 Hub 取", async () => {
    expect(await resolveKnowledgeFile({ ...ref, nodeId: "me" }, vi.fn())).toBe(
      "/files/x/a.pdf"
    )
    expect(call).not.toHaveBeenCalled()
    call.mockResolvedValue("/cache/a.pdf")
    expect(await resolveKnowledgeFile(ref, vi.fn())).toBe("/cache/a.pdf")
    expect(pullDeviceFile).not.toHaveBeenCalled()
  })

  it("Hub 上没有或取不到，再到原设备拉", async () => {
    pullDeviceFile.mockResolvedValue("/pull/a.pdf")
    call.mockResolvedValue(null)
    expect(await resolveKnowledgeFile(ref, vi.fn())).toBe("/pull/a.pdf")
    call.mockRejectedValue(new Error("hub"))
    expect(await resolveKnowledgeFile(ref, vi.fn())).toBe("/pull/a.pdf")
    pullDeviceFile.mockRejectedValue(new Error("offline"))
    await expect(resolveKnowledgeFile(ref, vi.fn())).rejects.toThrow("hub")
    listDevices.mockResolvedValue([])
    call.mockResolvedValue(null)
    await expect(resolveKnowledgeFile(ref, vi.fn())).rejects.toBeInstanceOf(
      KnowledgeFileDeviceUnknown
    )
  })

  it("取消后不再去别处取", async () => {
    call.mockReturnValue(new Promise(() => {}))
    expect(
      await resolveKnowledgeFile(ref, (_, cancel) => queueMicrotask(cancel))
    ).toBeNull()
    expect(pullDeviceFile).not.toHaveBeenCalled()
  })
})
