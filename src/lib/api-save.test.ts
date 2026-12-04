import { beforeEach, describe, expect, it, vi } from "vitest"

const callRaw = vi.fn()
const call = vi.fn()
vi.mock("./transport", () => ({
  getTransport: () => ({ callRaw, call }),
}))

import { saveBinaryFile, saveFileContent } from "./api"

const sha256 = async (text: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
    ),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("")

/** 宿主的拼接：按 UTF-8 字节换掉 [start, end) */
function applyPatch(
  base: string,
  patch: { start: number; end: number; insert: string }
) {
  const bytes = new TextEncoder().encode(base)
  return new TextDecoder().decode(
    new Uint8Array([
      ...bytes.slice(0, patch.start),
      ...new TextEncoder().encode(patch.insert),
      ...bytes.slice(patch.end),
    ])
  )
}

describe("saveFileContent", () => {
  beforeEach(() => call.mockReset())

  it.each([
    ["middle edit", "hello world", "hello brave world"],
    ["append", "abc", "abcdef"],
    ["delete", "abcdef", "abef"],
    ["multibyte", "前中后", "前文字后"],
    // 改动落在代理对（emoji）中间：不能切开
    ["surrogate pair", "a😀b", "a😃b"],
    ["unchanged", "same", "same"],
  ])(
    "sends only the changed span (%s), without content",
    async (_, base, next) => {
      call.mockResolvedValue({ etag: "e2" })
      await saveFileContent("/root", "f.md", next, "e1", base)

      expect(call).toHaveBeenCalledTimes(1)
      const [cmd, args] = call.mock.calls[0]
      expect(cmd).toBe("save_file_content")
      // 旧宿主靠缺 content 报错来拒收改动段：这个参数绝不能出现
      expect(args).not.toHaveProperty("content")
      expect(args.expectedEtag).toBe("e1")
      expect(args.sha256).toBe(await sha256(next))
      expect(applyPatch(base, args.patch)).toBe(next)
      expect(args.patch.insert.length).toBeLessThanOrEqual(next.length)
    }
  )

  it("falls back to the whole content when the host refuses the patch", async () => {
    call
      .mockRejectedValueOnce(new Error("missing required key content"))
      .mockResolvedValueOnce({ etag: "e2" })
    await saveFileContent("/root", "f.md", "new", "e1", "old")

    expect(call).toHaveBeenCalledTimes(2)
    expect(call.mock.calls[1][1]).toEqual({
      rootPath: "/root",
      path: "f.md",
      content: "new",
      expectedEtag: "e1",
    })
  })

  it("sends the whole content without a known disk version", async () => {
    call.mockResolvedValue({ etag: "e2" })
    await saveFileContent("/root", "f.md", "new", null, "old")
    expect(call.mock.calls[0][1]).toHaveProperty("content", "new")
  })
})

describe("saveBinaryFile", () => {
  beforeEach(() => callRaw.mockReset())

  it("sends only the tail past `keep`, with the path out of x-berth-path", async () => {
    callRaw.mockResolvedValue(null)
    await saveBinaryFile("/a b.pdf", new TextEncoder().encode("HEADnew"), 4)

    expect(callRaw).toHaveBeenCalledTimes(1)
    const [cmd, body, headers] = callRaw.mock.calls[0]
    expect(cmd).toBe("save_binary_file")
    expect(new TextDecoder().decode(body)).toBe("new")
    // 旧宿主靠缺 x-berth-path 报错来拒收尾段：这个头绝不能出现
    expect(headers).not.toHaveProperty("x-berth-path")
    expect(headers["x-berth-splice-path"]).toBe(encodeURIComponent("/a b.pdf"))
    expect(headers["x-berth-splice-at"]).toBe("4")
    // 整份（不是尾段）的哈希：printf HEADnew | sha256sum
    expect(headers["x-berth-sha256"]).toBe(
      "39241c35845782c0f3072dfcdb56be2cff088c3c4a30d94715928230e0577673"
    )
  })

  it("falls back to the whole file when the host refuses the tail", async () => {
    callRaw
      .mockRejectedValueOnce(new Error("Missing x-berth-path header"))
      .mockResolvedValueOnce(null)
    const bytes = new TextEncoder().encode("HEADnew")
    await saveBinaryFile("/a.pdf", bytes, 4)

    expect(callRaw).toHaveBeenCalledTimes(2)
    const [, body, headers] = callRaw.mock.calls[1]
    expect(body).toBe(bytes)
    expect(headers).toEqual({ "x-berth-path": encodeURIComponent("/a.pdf") })
  })

  it("sends the whole file when nothing is known to be kept", async () => {
    callRaw.mockResolvedValue(null)
    await saveBinaryFile("/a.pdf", new Uint8Array([1, 2]))
    expect(callRaw.mock.calls[0][2]).toEqual({
      "x-berth-path": encodeURIComponent("/a.pdf"),
    })
  })
})
