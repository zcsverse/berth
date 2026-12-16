import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mockHubSyncList = vi.fn()
let catalogSynced: () => void
const mockHubSyncGetItem = vi.fn()
const mockHubSyncPutItem = vi.fn()
const mockHubSyncDeleteItem = vi.fn()

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>()
  return {
    ...actual,
    hubSyncList: (...args: unknown[]) => mockHubSyncList(...args),
    hubSyncStatus: async () => ({
      configured: true,
      online: false,
      readonly: true,
      lastSeq: 2,
    }),
    subscribeHubSyncCatalogSynced: async (handler: () => void) => {
      catalogSynced = handler
      return () => {}
    },
    subscribeHubSyncChanges: async () => () => {},
    subscribeHubSyncStatus: async () => () => {},
    hubSyncGetItem: (...args: unknown[]) => mockHubSyncGetItem(...args),
    hubSyncPutItem: (...args: unknown[]) => mockHubSyncPutItem(...args),
    hubSyncDeleteItem: (...args: unknown[]) => mockHubSyncDeleteItem(...args),
  }
})

import type { SyncItemHeader } from "@/lib/transport"
import {
  MAX_SHARED_NOTE_EXCERPT_CHARS,
  buildKnowledgeFolderTree,
  buildNoteExcerpt,
  createSharedNote,
  deleteSharedNote,
  evaluateNoteDetailFreshness,
  filterSharedNoteSummaries,
  loadSharedNote,
  mergeNoteHeaderMonotonic,
  normalizeNoteFolder,
  updateSharedNote,
  useSharedKnowledge,
  type SharedNoteMeta,
  listKnowledgeFolders,
  type SharedNoteSummary,
} from "./hub-knowledge"

function makeNoteHeader(
  id: string,
  meta: SharedNoteMeta,
  overrides?: Partial<SyncItemHeader<SharedNoteMeta>>
): SyncItemHeader<SharedNoteMeta> {
  return {
    kind: "knowledge",
    id,
    revision: 1,
    seq: 1,
    meta,
    updated_at: meta.updatedAt,
    updated_by: "node-a",
    deleted: false,
    ...overrides,
  }
}

describe("hub-knowledge", () => {
  beforeEach(() => {
    mockHubSyncList.mockReset()
    mockHubSyncGetItem.mockReset()
    mockHubSyncPutItem.mockReset()
    mockHubSyncDeleteItem.mockReset()
  })

  it("离线检索正文命中，不重复按标题过滤，重连后撤掉已删除的笔记", async () => {
    const note = makeNoteHeader("note-1", {
      title: "设计",
      tags: [],
      updatedAt: 10,
    })
    mockHubSyncList.mockResolvedValue([note])
    const { result, unmount } = renderHook(() =>
      useSharedKnowledge({ query: "只在文末" })
    )
    await waitFor(() => expect(result.current.notes).toHaveLength(1))
    expect(mockHubSyncList).toHaveBeenCalledWith("knowledge", "只在文末")
    expect(mockHubSyncGetItem).not.toHaveBeenCalled()
    expect(result.current.canWrite).toBe(false)
    mockHubSyncList.mockResolvedValue([])
    act(() => catalogSynced())
    await waitFor(() => expect(result.current.headers).toHaveLength(0))
    expect(result.current.notes).toEqual([])
    unmount()
  })

  it("自动生成严格 <= 200 字符的轻量摘要并归一化目录路径", () => {
    expect(normalizeNoteFolder(" /architecture//sync/ ")).toBe(
      "architecture/sync"
    )
    expect(normalizeNoteFolder("///")).toBeNull()

    const longMarkdown = `# 标题\n\n${"这是一段很长的架构笔记正文内容。".repeat(30)}`
    const excerpt = buildNoteExcerpt(longMarkdown)
    expect(excerpt).toBeDefined()
    expect(Array.from(excerpt!).length).toBeLessThanOrEqual(
      MAX_SHARED_NOTE_EXCERPT_CHARS
    )
    expect(excerpt).not.toContain("# ")
  })

  it("本地目录瞬时筛选：支持 folder（含子目录）、tag 与关键词，过滤墓碑且零网络请求", () => {
    const headers = [
      makeNoteHeader("note-1", {
        title: "Hub 同步协议",
        folder: "architecture/sync",
        tags: ["Hub", "Sync"],
        excerpt: "增量流与 304 按需读取",
        updatedAt: 2000,
      }),
      makeNoteHeader("note-2", {
        title: "发布清单",
        folder: "ops",
        tags: ["release"],
        excerpt: "版本发布前核对项",
        updatedAt: 3000,
      }),
      makeNoteHeader(
        "note-3",
        {
          title: "已删除笔记",
          folder: "architecture/sync",
          tags: ["Hub"],
          updatedAt: 4000,
        },
        { deleted: true }
      ),
    ]

    expect(
      filterSharedNoteSummaries(headers, { folder: "architecture" }).map(
        (n) => n.id
      )
    ).toEqual(["note-1"])

    expect(
      filterSharedNoteSummaries(headers, { tag: "hub" }).map((n) => n.id)
    ).toEqual(["note-1"])

    expect(
      filterSharedNoteSummaries(headers, { query: "304" }).map((n) => n.id)
    ).toEqual(["note-1"])

    expect(filterSharedNoteSummaries(headers).map((n) => n.id)).toEqual([
      "note-2",
      "note-1",
    ])
    expect(mockHubSyncGetItem).not.toHaveBeenCalled()
  })

  it("按需读取正文与显式创建/乐观锁更新/冲突透传/软删除", async () => {
    mockHubSyncGetItem.mockResolvedValueOnce({
      item: {
        kind: "knowledge",
        id: "note-1",
        revision: 2,
        seq: 8,
        meta: {
          title: "Hub 同步协议",
          folder: "architecture/sync",
          tags: ["sync"],
          excerpt: "摘要",
          updatedAt: 2000,
        },
        body: { markdown: "# 完整正文\n按需加载" },
        updated_at: 2000,
        updated_by: "node-a",
        deleted: false,
      },
      fromCache: true,
      notModified: true,
    })

    const detail = await loadSharedNote("note-1")
    expect(mockHubSyncGetItem).toHaveBeenCalledWith("knowledge", "note-1")
    expect(detail?.summary.revision).toBe(2)
    expect(detail?.fromCache).toBe(true)
    expect(detail?.notModified).toBe(true)
    expect(detail?.body.markdown).toBe("# 完整正文\n按需加载")

    // 创建笔记（baseRev = 0）
    mockHubSyncPutItem.mockResolvedValueOnce({
      status: "applied",
      header: makeNoteHeader("note_custom", {
        title: "设计笔记",
        folder: "arch",
        tags: ["design"],
        excerpt: "核心思路",
        updatedAt: 5000,
      }),
    })
    const created = await createSharedNote({
      id: "note_custom",
      title: " 设计笔记 ",
      folder: "/arch/",
      tags: ["design", "DESIGN"],
      markdown: "## 核心思路\n轻量增量同步",
    })
    expect(created.status).toBe("applied")
    expect(mockHubSyncPutItem).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "knowledge",
        id: "note_custom",
        baseRev: 0,
        meta: expect.objectContaining({
          title: "设计笔记",
          folder: "arch",
          tags: ["design"],
          excerpt: "核心思路 轻量增量同步",
        }),
        body: { markdown: "## 核心思路\n轻量增量同步" },
      })
    )

    // 乐观锁冲突透传
    mockHubSyncPutItem.mockResolvedValueOnce({
      status: "conflict",
      conflict: {
        current_rev: 3,
        current_meta: { title: "远端新版", tags: [], updatedAt: 6000 },
        deleted: false,
      },
    })
    const conflict = await updateSharedNote({
      id: "note_custom",
      baseRev: 1,
      title: "过期编辑",
      markdown: "不应覆盖",
    })
    expect(conflict.status).toBe("conflict")

    // 软删除
    mockHubSyncDeleteItem.mockResolvedValueOnce({
      status: "applied",
      header: makeNoteHeader(
        "note_custom",
        { title: "远端新版", tags: [], updatedAt: 6000 },
        { revision: 4, deleted: true }
      ),
    })
    const deleted = await deleteSharedNote({ id: "note_custom", baseRev: 3 })
    expect(deleted.status).toBe("applied")
    expect(mockHubSyncDeleteItem).toHaveBeenCalledWith({
      kind: "knowledge",
      id: "note_custom",
      baseRev: 3,
    })
  })

  it("R03：仅改标题时保留 folder、tags、excerpt 与未知嵌套扩展字段", async () => {
    const rawMeta = {
      title: "原笔记",
      folder: "architecture/sync",
      tags: ["Hub", "R03"],
      excerpt: "手工摘要",
      updatedAt: 1000,
      extMeta: { source: "adr", refs: [1, 2] },
    }
    const rawBody = {
      markdown: "# 原正文",
      attachments: [{ name: "diagram.svg" }],
    }

    mockHubSyncPutItem.mockResolvedValueOnce({
      status: "applied",
      header: makeNoteHeader(
        "note-r03",
        {
          title: "新标题",
          folder: "architecture/sync",
          tags: ["Hub", "R03"],
          excerpt: "手工摘要",
          updatedAt: 2000,
        },
        { revision: 2 }
      ),
    })

    await updateSharedNote({
      id: "note-r03",
      baseRev: 1,
      title: "新标题",
      baseMeta: rawMeta,
      baseBody: rawBody,
    })

    expect(mockHubSyncPutItem).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "knowledge",
        id: "note-r03",
        baseRev: 1,
        meta: expect.objectContaining({
          title: "新标题",
          folder: "architecture/sync",
          tags: ["Hub", "R03"],
          excerpt: "手工摘要",
          extMeta: { source: "adr", refs: [1, 2] },
        }),
        body: {
          markdown: "# 原正文",
          attachments: [{ name: "diagram.svg" }],
        },
      })
    )
  })

  it("R06/R07：乱序合入防回滚复活，且仅收到 catalog-synced 更新/删除后识别过期与删除", () => {
    const v3 = makeNoteHeader(
      "n-mono",
      { title: "v3", tags: [], updatedAt: 3000 },
      { revision: 3, seq: 3 }
    )
    const v2 = makeNoteHeader(
      "n-mono",
      { title: "v2", tags: [], updatedAt: 2000 },
      { revision: 2, seq: 2 }
    )
    const del4 = makeNoteHeader(
      "n-mono",
      { title: "v3", tags: [], updatedAt: 4000 },
      { revision: 4, seq: 4, deleted: true }
    )

    let state = mergeNoteHeaderMonotonic([], v3)
    state = mergeNoteHeaderMonotonic(state, v2)
    expect(state[0].revision).toBe(3)
    state = mergeNoteHeaderMonotonic(state, del4)
    state = mergeNoteHeaderMonotonic(state, v3)
    expect(state[0].deleted).toBe(true)

    const opened = {
      summary: {
        id: "n-r07",
        revision: 1,
        seq: 1,
        title: "旧笔记",
        folder: null,
        tags: [],
        excerpt: null,
        updatedAt: 1000,
        updatedBy: "node-a",
      },
    }
    expect(
      evaluateNoteDetailFreshness(
        opened,
        [
          makeNoteHeader(
            "n-r07",
            { title: "新笔记", tags: [], updatedAt: 2000 },
            { revision: 2, seq: 5 }
          ),
        ],
        {}
      )
    ).toBe("stale")
    expect(evaluateNoteDetailFreshness(opened, [], {})).toBe("deleted")
  })

  it("buildKnowledgeFolderTree 按斜杠构建多层目录树并汇总递归计数", () => {
    const makeSummary = (
      id: string,
      title: string,
      folder: string | null
    ): SharedNoteSummary => ({
      id,
      revision: 1,
      seq: 1,
      title,
      folder,
      tags: [],
      excerpt: null,
      updatedAt: 1000,
      updatedBy: "node-a",
    })

    const tree = buildKnowledgeFolderTree([
      makeSummary("n1", "Root Note", null),
      makeSummary("n2", "Sync Protocol", "architecture/sync/v2"),
      makeSummary("n3", "Arch Overview", "/architecture/"),
      makeSummary("n4", "Electron Host", "architecture\\desktop\\electron"),
      makeSummary("n5", "Empty Folder Note", "   /  "),
    ])

    expect(tree.rootNotes.map((n) => n.id)).toEqual(["n1", "n5"])
    expect(tree.folders).toHaveLength(1)

    const arch = tree.folders[0]
    expect(arch.path).toBe("architecture")
    expect(arch.name).toBe("architecture")
    expect(arch.totalNotes).toBe(3)
    expect(arch.notes.map((n) => n.id)).toEqual(["n3"])
    expect(arch.children.map((c) => c.name)).toEqual(["desktop", "sync"])

    const desktop = arch.children[0]
    expect(desktop.path).toBe("architecture/desktop")
    expect(desktop.totalNotes).toBe(1)
    expect(desktop.children[0].path).toBe("architecture/desktop/electron")
    expect(desktop.children[0].notes.map((n) => n.id)).toEqual(["n4"])

    const sync = arch.children[1]
    expect(sync.path).toBe("architecture/sync")
    expect(sync.totalNotes).toBe(1)
    expect(sync.children[0].path).toBe("architecture/sync/v2")
    expect(sync.children[0].notes.map((n) => n.id)).toEqual(["n2"])
  })
})

describe("listKnowledgeFolders", () => {
  it("lists every folder path with its parents, normalized and deduped", () => {
    const note = (id: string, folder: string | null) =>
      ({ id, folder }) as unknown as SharedNoteSummary
    expect(
      listKnowledgeFolders([
        note("a", "设计\\同步/"),
        note("b", "设计"),
        note("c", null),
        note("d", "归档/2026/12"),
      ])
    ).toEqual(["归档", "归档/2026", "归档/2026/12", "设计", "设计/同步"])
  })
})
