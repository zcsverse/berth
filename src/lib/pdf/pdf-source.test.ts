import { afterEach, describe, expect, it, vi } from "vitest"

const call = vi.fn()

vi.mock("@/lib/transport", () => ({
  isDesktop: () => true,
  getTransport: () => ({ call }),
}))
const remote = vi.hoisted(() => ({ value: false }))
vi.mock("@/lib/transport/detect", () => ({
  isRemoteBrowser: () => remote.value,
}))

import { openPdfSource } from "./pdf-source"

afterEach(() => {
  call.mockReset()
  remote.value = false
  vi.unstubAllGlobals()
})

/** 内存版 Cache Storage：按 URL 存 Response */
function fakeCaches() {
  const entries = new Map<string, Response>()
  const cache = {
    match: async (url: string) => entries.get(url)?.clone(),
    put: async (url: string, response: Response) => {
      entries.delete(url)
      entries.set(url, response)
    },
    keys: async () => [...entries.keys()].map((url) => ({ url })),
    delete: async (key: { url: string }) => entries.delete(key.url),
  }
  return { entries, caches: { open: async () => cache } }
}

describe("openPdfSource", () => {
  it("opens a local desktop PDF as a range source", async () => {
    call
      .mockResolvedValueOnce({
        sourceId: "src-1",
        length: 4,
        sourceVersion: "v1",
      })
      .mockResolvedValueOnce(new Uint8Array([1, 2, 3, 4]))
      .mockResolvedValueOnce(undefined)

    const source = await openPdfSource({ rootPath: "/repo", path: "a.pdf" })
    expect(source.kind).toBe("range")
    if (source.kind !== "range") throw new Error("expected range source")
    const bytes = await source.read(0, 4, new AbortController().signal)
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4])
    expect(source.length).toBe(4)

    await source.close()
    expect(call).toHaveBeenNthCalledWith(1, "open_local_pdf_source", {
      rootPath: "/repo",
      path: "a.pdf",
    })
    expect(call).toHaveBeenNthCalledWith(
      2,
      "read_local_pdf_range",
      {
        sourceId: "src-1",
        begin: 0,
        end: 4,
      },
      { device: undefined, signal: expect.any(AbortSignal) }
    )
    expect(call).toHaveBeenNthCalledWith(
      3,
      "close_local_pdf_source",
      { sourceId: "src-1" },
      { device: undefined }
    )
  })

  it("sends reads of a device PDF to the device that opened it", async () => {
    call
      .mockResolvedValueOnce({
        sourceId: "src-2",
        length: 2,
        sourceVersion: "v",
      })
      .mockResolvedValueOnce(new Uint8Array([7, 8]))
      .mockResolvedValueOnce(undefined)

    const source = await openPdfSource({
      rootPath: "berth-device://3/home/me/paper",
      path: "main.pdf",
    })
    if (source.kind !== "range") throw new Error("expected range source")
    await source.read(0, 2, new AbortController().signal)
    await source.close()

    expect(call.mock.calls[1]?.[2]).toEqual({
      device: 3,
      signal: expect.any(AbortSignal),
    })
    expect(call.mock.calls[2]?.[2]).toEqual({ device: 3 })
  })

  it("in a remote browser, chunks read once are reused after a reload until the file changes", async () => {
    remote.value = true
    const { entries, caches } = fakeCaches()
    vi.stubGlobal("caches", caches)
    const open = async (version: string) => {
      call.mockResolvedValueOnce({
        sourceId: "s",
        length: 4,
        sourceVersion: version,
      })
      const source = await openPdfSource({ rootPath: "/repo", path: "a.pdf" })
      if (source.kind !== "range") throw new Error("expected range source")
      return source
    }
    const signal = new AbortController().signal
    const read = async (source: Awaited<ReturnType<typeof open>>) =>
      Array.from(await source.read(0, 4, signal))

    const first = await open("v1")
    call.mockResolvedValueOnce(new Uint8Array([1, 2, 3, 4]))
    expect(await read(first)).toEqual([1, 2, 3, 4])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(entries.size).toBe(1)

    // 刷新后同一版本：不再请求宿主
    call.mockClear()
    expect(await read(await open("v1"))).toEqual([1, 2, 3, 4])
    expect(call).toHaveBeenCalledTimes(1)
    expect(call).not.toHaveBeenCalledWith(
      "read_local_pdf_range",
      expect.anything(),
      expect.anything()
    )

    // 文件变了（新版本）：旧块删掉，重新读
    const changed = await open("v2")
    call.mockResolvedValueOnce(new Uint8Array([9, 9, 9, 9]))
    expect(await read(changed)).toEqual([9, 9, 9, 9])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect([...entries.keys()].every((url) => url.includes("/v2/"))).toBe(true)
  })
})
