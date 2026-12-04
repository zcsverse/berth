import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  clearPendingFileDraft,
  consumeMatchingFileDraft,
  loadEditorScrollTop,
  markFileSaving,
  saveEditorScrollTop,
  savePendingFileDraft,
} from "./file-session-state"

describe("file-session-state", () => {
  beforeEach(() => {
    window.sessionStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
    window.sessionStorage.clear()
  })

  it("saves, restores, and clears editor scrollTop", () => {
    expect(loadEditorScrollTop("file:/a.ts")).toBe(0)

    saveEditorScrollTop("file:/a.ts", 420.6)
    expect(loadEditorScrollTop("file:/a.ts")).toBe(421)

    saveEditorScrollTop("file:/a.ts", 0)
    expect(loadEditorScrollTop("file:/a.ts")).toBe(0)
  })

  it("restores draft only when etag matches and consumes it once", () => {
    savePendingFileDraft("/repo/note.md", {
      content: "unsaved text",
      etag: "etag-1",
    })

    // 服务端 etag 变了：不静默覆盖，直接丢弃草稿
    expect(
      consumeMatchingFileDraft("/repo/note.md", "etag-2", "disk")
    ).toBeNull()
    expect(
      consumeMatchingFileDraft("/repo/note.md", "etag-1", "disk")
    ).toBeNull()

    // 服务端 etag 一致：恢复并消费一次
    savePendingFileDraft("/repo/note.md", {
      content: "unsaved text 2",
      etag: "etag-1",
    })
    expect(consumeMatchingFileDraft("/repo/note.md", "etag-1", "disk")).toBe(
      "unsaved text 2"
    )
    expect(
      consumeMatchingFileDraft("/repo/note.md", "etag-1", "disk")
    ).toBeNull()
  })

  it("restores a draft written while a save was in flight once that save has landed", () => {
    // 保存 A 已发出还没回音，又画了几笔 B，页面就被刷新：服务端照样写完 A，etag 变了
    markFileSaving("/repo/n.note.md", "A")
    savePendingFileDraft("/repo/n.note.md", { content: "AB", etag: "e0" })
    markFileSaving("/repo/n.note.md", null)
    expect(consumeMatchingFileDraft("/repo/n.note.md", "e1", "A")).toBe("AB")

    // 磁盘既不是草稿的底也不是那次保存（外部改过）：不覆盖
    markFileSaving("/repo/n.note.md", "A")
    savePendingFileDraft("/repo/n.note.md", { content: "AB", etag: "e0" })
    markFileSaving("/repo/n.note.md", null)
    expect(consumeMatchingFileDraft("/repo/n.note.md", "e2", "X")).toBeNull()
  })

  it("expires drafts after TTL and clears explicitly after save", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"))

    savePendingFileDraft("/repo/a.md", { content: "draft a", etag: "e1" })
    clearPendingFileDraft("/repo/a.md")
    expect(consumeMatchingFileDraft("/repo/a.md", "e1", "disk")).toBeNull()

    savePendingFileDraft("/repo/b.md", { content: "draft b", etag: "e2" })
    vi.advanceTimersByTime(31 * 60 * 1000)
    expect(consumeMatchingFileDraft("/repo/b.md", "e2", "disk")).toBeNull()
  })
})
