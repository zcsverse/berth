import { afterEach, describe, expect, it } from "vitest"
import {
  buildExpertTabId,
  buildHubNoteTabId,
  buildPluginPageTabId,
  buildTaskTabId,
  buildThreadTabId,
  buildTodoTabId,
  buildTranscriptTabId,
  DEVICES_TAB_ID,
  type BrowserWorkspaceTab,
  type DevicesWorkspaceTab,
  type DiffWorkspaceTab,
  type ExpertWorkspaceTab,
  type FileWorkspaceTab,
  type HubNoteWorkspaceTab,
  type PluginPageWorkspaceTab,
  type ResourceFileWorkspaceTab,
  type RichDiffWorkspaceTab,
  type TaskWorkspaceTab,
  type TextFileWorkspaceTab,
  type ThreadWorkspaceTab,
  type TodoWorkspaceTab,
  type TranscriptWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import {
  resolveWorkspaceTabContext,
  workspaceTabContextDocumentId,
} from "@/lib/files/workspace-context-registry"
import {
  registerDocument,
  resetDocumentContextStore,
  useDocumentContextStore,
} from "@/stores/document-context-store"

const BASE = {
  folderId: 1,
  description: null,
  loading: false,
  saveState: "idle" as const,
  saveError: null,
}

const ALL_TABS: FileWorkspaceTab[] = [
  {
    ...BASE,
    id: "file:/repo/src/app.ts",
    kind: "file",
    dataMode: "text",
    previewKind: "text",
    title: "app.ts",
    path: "/repo/src/app.ts",
    language: "typescript",
    content: "const x = 1",
    savedContent: "const x = 1",
    isDirty: false,
    etag: null,
    mtimeMs: 1700000000000,
    readonly: false,
    lineEnding: "lf",
  } satisfies TextFileWorkspaceTab,
  {
    ...BASE,
    id: "file:/repo/docs/paper.pdf",
    kind: "file",
    dataMode: "resource",
    title: "paper.pdf",
    path: "/repo/docs/paper.pdf",
    preview: { kind: "pdf", revision: 3 },
    readonly: true,
  } satisfies ResourceFileWorkspaceTab,
  {
    ...BASE,
    id: "diff:working:all",
    kind: "diff",
    title: "Working Tree",
    path: null,
    language: "diff",
    content: "diff --git a/a b/a",
    readonly: true,
  } satisfies DiffWorkspaceTab,
  {
    ...BASE,
    id: "diff:working:/repo/src/app.ts",
    kind: "rich-diff",
    title: "app.ts (Diff)",
    path: "/repo/src/app.ts",
    language: "typescript",
    content: "fallback",
    originalContent: "const x = 1",
    modifiedContent: "const x = 2",
    readonly: true,
  } satisfies RichDiffWorkspaceTab,
  {
    ...BASE,
    id: buildTranscriptTabId(42),
    kind: "transcript",
    conversationId: 42,
    agentType: "claude_code",
    folderId: 1,
    title: "Fix build",
    path: null,
    readonly: true,
  } satisfies TranscriptWorkspaceTab,
  {
    ...BASE,
    id: buildTaskTabId(1, "task-01"),
    kind: "task",
    folderId: 1,
    taskDirName: "task-01",
    title: "Task 01",
    path: null,
    readonly: true,
  } satisfies TaskWorkspaceTab,
  {
    ...BASE,
    id: buildPluginPageTabId("monitor", "overview"),
    kind: "plugin-page",
    plugin: "monitor",
    viewId: "overview",
    page: "index.html",
    params: {},
    permissions: [],
    title: "Monitor",
    path: null,
    readonly: true,
  } satisfies PluginPageWorkspaceTab,
  {
    ...BASE,
    id: DEVICES_TAB_ID,
    kind: "devices",
    title: "Devices",
    path: null,
    readonly: true,
  } satisfies DevicesWorkspaceTab,
  {
    ...BASE,
    id: "browser:1",
    kind: "browser",
    url: "https://example.com/docs",
    title: "Example Docs",
    path: null,
    readonly: true,
  } satisfies BrowserWorkspaceTab,
  {
    ...BASE,
    id: buildHubNoteTabId("note-123"),
    kind: "hub-note",
    noteId: "note-123",
    title: "Shared Architecture",
    path: null,
    readonly: true,
  } satisfies HubNoteWorkspaceTab,
  {
    ...BASE,
    id: buildTodoTabId("todo-7"),
    kind: "todo",
    todoId: "todo-7",
    title: "Release checklist",
    path: null,
    readonly: true,
  } satisfies TodoWorkspaceTab,
  {
    ...BASE,
    id: buildThreadTabId("alpha"),
    kind: "thread",
    threadName: "alpha",
    title: "Alpha Thread",
    path: null,
    readonly: true,
  } satisfies ThreadWorkspaceTab,
  {
    ...BASE,
    id: buildExpertTabId("reviewer"),
    kind: "expert",
    expertId: "reviewer",
    title: "Code Reviewer",
    path: null,
    readonly: true,
  } satisfies ExpertWorkspaceTab,
]

afterEach(() => {
  resetDocumentContextStore()
})

describe("resolveWorkspaceTabContext", () => {
  it("覆盖全部 13 种 FileWorkspaceTab 变体且无一遗漏", () => {
    expect(ALL_TABS).toHaveLength(13)
    const folders = [{ id: 1, path: "/repo" }]

    for (const tab of ALL_TABS) {
      const resolved = resolveWorkspaceTabContext(tab, { allFolders: folders })
      expect(resolved.document.id).toBe(workspaceTabContextDocumentId(tab))
      expect(resolved.document.title).toBe(tab.title)
    }
  })

  it("磁盘文本文件保留 clean/dirty 与 displayPath 规则", () => {
    const cleanTab = ALL_TABS[0] as TextFileWorkspaceTab
    const clean = resolveWorkspaceTabContext(cleanTab, {
      allFolders: [{ id: 1, path: "/repo" }],
      contentSourceKind: "markdown",
    })
    expect(clean).toEqual({
      strategy: "disk-file",
      document: {
        id: "file:/repo/src/app.ts",
        kind: "markdown",
        title: "app.ts",
        path: "/repo/src/app.ts",
        displayPath: "src/app.ts",
        mime: null,
        content: null,
        revision: "1700000000000",
      },
    })

    const dirty = resolveWorkspaceTabContext({
      ...cleanTab,
      isDirty: true,
      content: "const x = 2",
    })
    expect(dirty.strategy).toBe("disk-file")
    expect(dirty.document.content).toBe("const x = 2")
    expect(dirty.document.revision).toBe("dirty")
  })

  it("磁盘资源文件返回 disk-file 策略与 revision", () => {
    const resourceTab = ALL_TABS[1] as ResourceFileWorkspaceTab
    const resolved = resolveWorkspaceTabContext(resourceTab, {
      allFolders: [{ id: 1, path: "/repo" }],
    })
    expect(resolved).toEqual({
      strategy: "disk-file",
      document: {
        id: "file:/repo/docs/paper.pdf",
        kind: "pdf",
        title: "paper.pdf",
        path: "/repo/docs/paper.pdf",
        displayPath: "docs/paper.pdf",
        mime: null,
        content: null,
        revision: "3",
      },
    })
  })

  it("diff 与 rich-diff 返回 live-provider 策略并携带正文", () => {
    const diffTab = ALL_TABS[2] as DiffWorkspaceTab
    const richDiffTab = ALL_TABS[3] as RichDiffWorkspaceTab

    expect(resolveWorkspaceTabContext(diffTab)).toEqual({
      strategy: "live-provider",
      document: {
        id: "diff:diff:working:all",
        kind: "diff",
        title: "Working Tree",
        path: null,
        displayPath: null,
        mime: "text/plain",
        content: "diff --git a/a b/a",
        revision: null,
      },
    })

    const rich = resolveWorkspaceTabContext(richDiffTab)
    expect(rich.strategy).toBe("live-provider")
    expect(rich.document.content).toBe(
      "=== Original ===\nconst x = 1\n\n=== Modified ===\nconst x = 2"
    )
  })

  it("devices 返回 non-document 策略与显式空元数据", () => {
    const devicesTab = ALL_TABS.find(
      (tab): tab is DevicesWorkspaceTab => tab.kind === "devices"
    )!
    expect(resolveWorkspaceTabContext(devicesTab)).toEqual({
      strategy: "non-document",
      document: {
        id: DEVICES_TAB_ID,
        kind: "non-document",
        title: "Devices",
        path: null,
        url: null,
        mime: null,
        content: null,
        revision: null,
      },
    })
  })

  it("browser / hub-note / transcript 等 live-provider 兜底不会擦除子组件已登记正文", () => {
    const hubNoteTab = ALL_TABS.find(
      (tab): tab is HubNoteWorkspaceTab => tab.kind === "hub-note"
    )!
    // 1. 子组件先登记完整正文、mime 与 revision
    registerDocument({
      id: "hub-note:note-123",
      kind: "hub-note",
      title: "Shared Architecture",
      path: null,
      url: null,
      mime: "text/markdown",
      content: "# Architecture\n\nLive note body",
      revision: "5:2026-01-01T00:00:00Z",
    })
    // 2. 宿主随后因标题同步再次用兜底描述调用 registerDocument
    const hostFallback = resolveWorkspaceTabContext({
      ...hubNoteTab,
      title: "Shared Architecture (Renamed)",
    })
    expect(hostFallback.strategy).toBe("live-provider")
    registerDocument(hostFallback.document)

    const current = useDocumentContextStore.getState().current?.document
    expect(current).toEqual({
      id: "hub-note:note-123",
      kind: "hub-note",
      title: "Shared Architecture (Renamed)",
      path: null,
      url: null,
      mime: "text/markdown",
      content: "# Architecture\n\nLive note body",
      revision: "5:2026-01-01T00:00:00Z",
    })

    // 3. 新建未保存笔记（noteId: null）的 id 为 hub-note:new
    const newNoteTab: HubNoteWorkspaceTab = {
      ...hubNoteTab,
      id: buildHubNoteTabId(null),
      noteId: null,
    }
    expect(resolveWorkspaceTabContext(newNoteTab).document.id).toBe(
      "hub-note:new"
    )
  })

  it("browser 同 URL 更新标题保留正文，切换 URL 时清除旧页面快照", () => {
    const browserTab = ALL_TABS.find(
      (tab): tab is BrowserWorkspaceTab => tab.kind === "browser"
    )!
    registerDocument({
      id: browserTab.id,
      kind: "browser",
      title: "Example Docs",
      path: null,
      url: "https://example.com/docs",
      mime: "text/html",
      content: "Page A text",
      revision: "1",
    })

    // 同 URL 标题变更：保留正文
    registerDocument(
      resolveWorkspaceTabContext({
        ...browserTab,
        title: "Example Docs - Updated",
      }).document
    )
    expect(useDocumentContextStore.getState().current?.document.content).toBe(
      "Page A text"
    )

    // 导航到新 URL：清除旧页面正文，避免串页
    registerDocument(
      resolveWorkspaceTabContext({
        ...browserTab,
        url: "https://example.com/other",
        title: "Other Page",
      }).document
    )
    const afterNav = useDocumentContextStore.getState().current?.document
    expect(afterNav?.url).toBe("https://example.com/other")
    expect(afterNav?.content).toBeNull()
  })
})
