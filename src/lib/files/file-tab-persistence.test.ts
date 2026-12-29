import { describe, expect, it } from "vitest"
import {
  parseFileReaderState,
  serializeFileReaderState,
} from "@/lib/files/file-tab-persistence"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"

function textTab(path: string): FileWorkspaceTab {
  return {
    id: `file:${path}`,
    kind: "file",
    dataMode: "text",
    previewKind: "text",
    folderId: 7,
    title: "app.ts",
    description: path,
    path,
    language: "typescript",
    content: "large content is not persisted",
    savedContent: "large content is not persisted",
    isDirty: false,
    etag: "etag",
    mtimeMs: 1,
    readonly: false,
    lineEnding: "lf",
    loading: false,
    saveState: "idle",
    saveError: null,
  }
}

describe("file reader persistence", () => {
  it("stores only restorable metadata, not file content", () => {
    const state = serializeFileReaderState(
      [textTab("/repo/src/app.ts")],
      "file:/repo/src/app.ts"
    )

    expect(state).toEqual({
      version: 2,
      activeTabIdByFolder: {},
      tabs: [
        {
          kind: "file",
          path: "/repo/src/app.ts",
          folderId: 7,
          readonly: false,
        },
      ],
      activeTabId: "file:/repo/src/app.ts",
    })
    expect(JSON.stringify(state)).not.toContain("large content")
  })

  it("round-trips the project a file tab was opened in", () => {
    const tab = { ...textTab("/other/a.ts"), openedInFolderId: 3 }
    const state = serializeFileReaderState([tab], null)
    expect(state.tabs[0]).toMatchObject({ openedInFolderId: 3 })
    expect(parseFileReaderState(JSON.stringify(state)).tabs[0]).toMatchObject({
      openedInFolderId: 3,
    })
  })

  it("分得清手动固定的和打开时就是全局的；旧数据按手动固定", () => {
    const restored = (extra: Partial<FileWorkspaceTab>) =>
      parseFileReaderState(
        JSON.stringify(
          serializeFileReaderState(
            [{ ...textTab("/k/a.md"), ...extra } as FileWorkspaceTab],
            null
          )
        )
      ).tabs[0]
    expect(restored({ lifetime: "global" })).toMatchObject({
      pinnedByUser: false,
    })
    expect(restored({ lifetime: "global", pinnedByUser: true })).toMatchObject({
      pinnedByUser: true,
    })
    const legacy = { kind: "file", path: "/k/a.md", folderId: 7 }
    expect(
      parseFileReaderState(
        JSON.stringify({
          version: 2,
          tabs: [{ ...legacy, lifetime: "global" }],
        })
      ).tabs[0]
    ).toMatchObject({ pinnedByUser: true })
  })

  it("drops virtual and malformed tabs while parsing", () => {
    const state = parseFileReaderState(
      JSON.stringify({
        version: 1,
        activeTabId: 42,
        tabs: [
          {
            kind: "file",
            path: "/__berth_preview__/generated/readme.md",
            folderId: 7,
          },
          { kind: "file", path: "/repo/README.md", folderId: 7 },
          { kind: "web", url: 12, title: "bad", folderId: 7 },
          {
            kind: "web",
            url: "https://example.com",
            title: "legacy web reader tab",
            folderId: 7,
          },
        ],
      })
    )

    expect(state).toEqual({
      version: 2,
      activeTabIdByFolder: {},
      tabs: [
        {
          kind: "file",
          path: "/repo/README.md",
          folderId: 7,
          readonly: false,
        },
      ],
      activeTabId: null,
    })
  })

  it("falls back safely for corrupt storage", () => {
    expect(parseFileReaderState("not-json")).toEqual({
      version: 2,
      tabs: [],
      activeTabId: null,
      activeTabIdByFolder: {},
    })
  })

  it("drops Berth session tabs saved by older versions", () => {
    const saved = {
      version: 2,
      tabs: [
        {
          kind: "berth-session",
          session: "20261030-090000",
          title: "Berth · what changed?",
          folderId: 7,
        },
      ],
      activeTabId: null,
      activeTabIdByFolder: {},
    }
    expect(parseFileReaderState(JSON.stringify(saved)).tabs).toEqual([])
  })

  it("drops saved session transcript tabs and keeps the rest", () => {
    const saved = {
      version: 2,
      tabs: [
        {
          kind: "transcript",
          conversationId: 42,
          agentType: "codex",
          title: "Review",
          folderId: 7,
        },
        { kind: "file", path: "/repo/README.md", folderId: 7, readonly: false },
      ],
      activeTabId: "transcript:42",
      activeTabIdByFolder: { "7": "transcript:42" },
    }
    expect(parseFileReaderState(JSON.stringify(saved)).tabs).toEqual([
      { kind: "file", path: "/repo/README.md", folderId: 7, readonly: false },
    ])
  })

  it("round-trips browser tabs by id, url and title", () => {
    const state = serializeFileReaderState(
      [
        {
          id: "browser:agent-1-1",
          kind: "browser",
          folderId: null,
          lifetime: "global",
          url: "https://example.com/docs",
          title: "Docs",
          description: "https://example.com/docs",
          path: null,
          readonly: true,
          loading: false,
          saveState: "idle",
          saveError: null,
        },
      ],
      "browser:agent-1-1"
    )
    expect(parseFileReaderState(JSON.stringify(state)).tabs).toEqual([
      {
        kind: "browser",
        id: "browser:agent-1-1",
        url: "https://example.com/docs",
        title: "Docs",
        folderId: null,
      },
    ])
  })

  it("folds expert conversations saved as separate tabs into the single one", () => {
    const old = (threadName: string, expertId?: string) => ({
      kind: "thread",
      threadName,
      expertId,
      title: threadName,
    })
    const state = parseFileReaderState(
      JSON.stringify({
        version: 2,
        tabs: [
          old("expert-dev-1", "dev"),
          old("group-1"),
          old("expert-qa-expert-2"),
        ],
      })
    )
    expect(state.tabs).toEqual([
      { kind: "thread", threadName: "group-1", title: "group-1" },
      {
        kind: "expert-chat",
        threadName: "expert-qa-expert-2",
        expertId: "qa-expert",
        title: "expert-qa-expert-2",
      },
    ])
  })
})
