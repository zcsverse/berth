import { afterEach, describe, expect, it, vi } from "vitest"
import gallery from "../../private/gallery.js"
import library from "../../private/library.js"
import {
  createLruCache,
  createRenderQueue,
  thumbCacheKey,
} from "../render-queue.js"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function stubGalleryHost(overrides = {}) {
  const files = new Map()
  const exec = vi.fn()
  const listDir = vi.fn()
  const stat = vi.fn(async (p) =>
    files.has(p) ? { kind: "file", mtimeMs: 1000, size: 64 } : null
  )
  vi.stubGlobal("berth", {
    storage: { dir: "/state/excalidraw" },
    env: { project: async () => ({ root: "/repo" }) },
    process: { exec },
    fs: {
      resolve: async (p) => p,
      mkdir: vi.fn(),
      list: listDir,
      stat,
      readText: async (p) => {
        if (!files.has(p)) {
          throw Object.assign(new Error(`not found: ${p}`), {
            reason: "not-found",
          })
        }
        return files.get(p)
      },
      writeText: async (p, text) => void files.set(p, text),
      ...overrides.fs,
    },
    ...overrides.extra,
  })
  return { files, exec, listDir, stat }
}

describe("excalidraw zero-scan space gallery registry", () => {
  it("list 只读索引 JSON，绝不触发任何目录扫描或进程调用", async () => {
    const { exec, listDir } = stubGalleryHost()
    const res = await gallery({ action: "list" })
    expect(res.hasProject).toBe(true)
    expect(res.items).toEqual([])
    expect(exec).not.toHaveBeenCalled()
    expect(listDir).not.toHaveBeenCalled()
  })

  it("登记画板、保存静态缩略图，封存后彻底冻结不被覆写", async () => {
    const { files } = stubGalleryHost()
    const svg1 = "data:image/svg+xml;charset=utf-8,%3Csvg%3Ev1%3C/svg%3E"
    const svg2 = "data:image/svg+xml;charset=utf-8,%3Csvg%3Ev2%3C/svg%3E"

    const r1 = await gallery({
      action: "register",
      relative: "figures/arch.excalidraw",
      thumbSrc: svg1,
    })
    expect(r1.items).toHaveLength(1)
    const item = r1.items[0]
    expect(item.status).toBe("active")
    expect(item.thumbKey).toBeTruthy()
    expect(await gallery({ action: "getThumb", key: item.thumbKey })).toEqual({
      src: svg1,
    })

    // 封存该画板
    const archived = await gallery({
      action: "setStatus",
      id: item.id,
      status: "archived",
    })
    expect(archived.items[0].status).toBe("archived")
    expect(archived.items[0].archivedAt).toBeTypeOf("number")

    // 再次 register（模拟误打开查看）不应解除封存，也不应覆写冻结缩略图
    const afterReopen = await gallery({
      action: "register",
      relative: "figures/arch.excalidraw",
      thumbSrc: svg2,
    })
    expect(afterReopen.items[0].status).toBe("archived")
    expect(await gallery({ action: "getThumb", key: item.thumbKey })).toEqual({
      src: svg1,
    })
    expect(files.size).toBeGreaterThan(0)
  })

  it("源文件缺失时保留记录，支持重新关联新路径与移出索引", async () => {
    const { files } = stubGalleryHost()
    files.set("/repo/docs/new-arch.excalidraw", '{"elements":[]}')

    const reg = await gallery({
      action: "register",
      relative: "figures/old-arch.excalidraw",
    })
    const id = reg.items[0].id

    const marked = await gallery({
      action: "updateMeta",
      id,
      missing: true,
      note: "已移到 docs 目录",
    })
    expect(marked.items[0].missing).toBe(true)
    expect(marked.items[0].note).toBe("已移到 docs 目录")

    const relinked = await gallery({
      action: "relink",
      id,
      relative: "docs/new-arch.excalidraw",
    })
    expect(relinked.items[0].relative).toBe("docs/new-arch.excalidraw")
    expect(relinked.items[0].missing).toBe(false)

    const removed = await gallery({ action: "remove", id })
    expect(removed.items).toHaveLength(0)
    // 移出索引绝不删除磁盘源文件
    expect(files.has("/repo/docs/new-arch.excalidraw")).toBe(true)
  })

  it("手动 scanCandidates 仅返回尚未纳管的画板并过滤已登记条目", async () => {
    const { exec, files } = stubGalleryHost()
    files.set("/repo/figures/a.excalidraw", "{}")
    files.set("/repo/figures/b.excalidraw", "{}")
    exec.mockResolvedValue({
      code: 0,
      stdout: "figures/a.excalidraw\nfigures/b.excalidraw\n",
      stderr: "",
    })

    await gallery({ action: "register", relative: "figures/a.excalidraw" })
    const scan = await gallery({ action: "scanCandidates" })
    expect(scan.candidates.map((c) => c.relative)).toEqual([
      "figures/b.excalidraw",
    ])
  })
})

describe("excalidraw render-queue & LRU cache", () => {
  it("严格限制并发数并支持取消排队任务", async () => {
    const queue = createRenderQueue(2)
    let running = 0
    let maxRunning = 0
    const makeJob = (val) =>
      queue.enqueue(async () => {
        running++
        maxRunning = Math.max(maxRunning, running)
        await new Promise((r) => setTimeout(r, 15))
        running--
        return val
      })

    const j1 = makeJob(1)
    const j2 = makeJob(2)
    const j3 = makeJob(3)
    const j4 = makeJob(4)
    j3.cancel()

    const results = await Promise.all([j1.promise, j2.promise, j4.promise])
    expect(results).toEqual([1, 2, 4])
    expect(maxRunning).toBeLessThanOrEqual(2)
  })

  it("LRU 缓存按最近使用淘汰最旧条目", () => {
    const cache = createLruCache(2)
    cache.set("a", 1)
    cache.set("b", 2)
    expect(cache.get("a")).toBe(1)
    cache.set("c", 3)
    expect(cache.has("b")).toBe(false)
    expect(cache.get("a")).toBe(1)
    expect(cache.get("c")).toBe(3)
    expect(thumbCacheKey("x")).toMatch(/^t-/)
  })
})

describe("excalidraw library enhancements", () => {
  it("支持保存配色、粘贴参考图和自定义导出名称", async () => {
    const files = new Map()
    vi.stubGlobal("berth", {
      storage: { dir: "/state/excalidraw" },
      env: { project: async () => ({ root: "/repo" }) },
      fs: {
        mkdir: vi.fn(),
        stat: async (p) => (files.has(p) ? { kind: "file" } : null),
        writeText: async (p, text) => void files.set(p, text),
        readText: async (p) => {
          if (!files.has(p))
            throw Object.assign(new Error("missing"), { reason: "not-found" })
          return files.get(p)
        },
      },
    })

    const pal = await library({
      action: "addPalette",
      title: "Paper Blue",
      colors: "#1864ab, #ffd166",
    })
    expect(pal.kind).toBe("palette")
    expect(pal.colors).toEqual(["#1864AB", "#FFD166"])

    const ref = await library({
      action: "addImageData",
      title: "Architecture Ref",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      width: 400,
      height: 300,
    })
    expect(ref.kind).toBe("reference")
    expect(ref.path.endsWith(".svg")).toBe(true)

    const exp = await library({
      action: "exportShapes",
      name: "My Icons",
      content: JSON.stringify({ type: "excalidrawlib", libraryItems: [] }),
    })
    expect(exp.path).toBe("/repo/figures/my-icons.excalidrawlib")
  })
})
