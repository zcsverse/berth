// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { HubNoteWorkspaceTab } from "@/lib/files/file-workspace-tab"
import type { SharedNoteDetail } from "@/lib/hub-knowledge"

const loadNoteMock = vi.fn()
const createNoteMock = vi.fn()
const updateNoteMock = vi.fn()
const deleteNoteMock = vi.fn()
const acknowledgeNoteRefreshMock = vi.fn()
const updateHubWorkspaceTabTitleMock = vi.fn()

let mockCanWrite = true
let mockOnline = true
// 已有笔记的目录，用于下拉候选（稳定引用）
const MOCK_NOTES = [
  { id: "n1", folder: "design/sync" },
  { id: "n2", folder: "归档" },
  { id: "n3", folder: null },
]

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("@/lib/transport", () => ({
  getHubSessionKey: () => "session-1",
  hasTextLibrary: () => true,
}))

vi.mock("@/lib/hub-knowledge", async (importOriginal) => ({
  // 目录相关纯函数用真实实现
  listKnowledgeFolders: (
    await importOriginal<typeof import("@/lib/hub-knowledge")>()
  ).listKnowledgeFolders,
  normalizeNoteFolder: (
    await importOriginal<typeof import("@/lib/hub-knowledge")>()
  ).normalizeNoteFolder,
  evaluateNoteDetailFreshness: () => "fresh",
  useSharedKnowledge: () => ({
    status: { online: mockOnline },
    canWrite: mockCanWrite,
    headers: [],
    notes: MOCK_NOTES,
    staleNoteIds: {},
    acknowledgeNoteRefresh: acknowledgeNoteRefreshMock,
    loadNote: loadNoteMock,
    createNote: createNoteMock,
    updateNote: updateNoteMock,
    deleteNote: deleteNoteMock,
  }),
}))

vi.mock("./hub-workspace-tabs", () => ({
  closeAllHubWorkspaceTabs: vi.fn(),
  closeHubWorkspaceTab: vi.fn(),
  openHubNoteTab: vi.fn(),
  updateHubWorkspaceTabTitle: (...args: unknown[]) =>
    updateHubWorkspaceTabTitleMock(...args),
}))

vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => ({
    openFilePreview: vi.fn(),
  }),
}))

vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100 }),
  useEditorFont: () => ({
    editorFontStack: "monospace",
    editorFontSize: 14,
    editorLigatures: false,
    editorWordWrap: true,
    setEditorWordWrap: vi.fn(),
    editorVim: false,
  }),
}))

vi.mock("@/components/files/formats/text/use-markdown-live-preview", () => ({
  useMarkdownLivePreview: () => ["mock-live-preview-ext"],
}))

vi.mock("@/components/editor/code-editor", () => ({
  CodeEditor: ({
    value,
    onChange,
    capabilities,
    languageExtension,
  }: {
    value: string
    onChange?: (val: string) => void
    capabilities?: { readOnly?: boolean; lineNumbers?: boolean }
    languageExtension?: unknown
  }) => (
    <textarea
      data-testid="mock-code-editor"
      data-readonly={String(Boolean(capabilities?.readOnly))}
      data-line-numbers={String(Boolean(capabilities?.lineNumbers))}
      data-has-live-preview={String(
        Array.isArray(languageExtension) &&
          languageExtension.includes("mock-live-preview-ext")
      )}
      value={value}
      readOnly={capabilities?.readOnly}
      onChange={(e) => onChange?.(e.target.value)}
    />
  ),
}))

import { HubSharedNoteViewer } from "./hub-shared-note-viewer"
import { closeHubWorkspaceTab } from "./hub-workspace-tabs"

const SAMPLE_DETAIL: SharedNoteDetail = {
  summary: {
    id: "note_1",
    title: "架构笔记",
    folder: "design",
    tags: ["sync", "markdown"],
    excerpt: "正文",
    revision: 3,
    seq: 3,
    updatedAt: "2026-12-14T00:00:00Z",
    deleted: false,
  },
  body: { markdown: "# 标题\n\n初始正文" },
  rawMeta: { title: "架构笔记", folder: "design", tags: ["sync", "markdown"] },
  rawBody: { markdown: "# 标题\n\n初始正文" },
}

const SAMPLE_TAB: HubNoteWorkspaceTab = {
  id: "hub-note:note_1",
  kind: "hub-note",
  title: "架构笔记",
  noteId: "note_1",
}

describe("HubSharedNoteViewer", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCanWrite = true
    mockOnline = true
    loadNoteMock.mockResolvedValue(SAMPLE_DETAIL)
    updateNoteMock.mockResolvedValue({
      status: "applied",
      header: {
        id: "note_1",
        revision: 4,
        seq: 4,
        updated_at: "2026-12-14T00:05:00Z",
        meta: SAMPLE_DETAIL.rawMeta,
      },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it("笔记已被删除时关掉标签；读取失败不关", async () => {
    loadNoteMock.mockRejectedValue(new Error("offline"))
    const { unmount } = render(<HubSharedNoteViewer tab={SAMPLE_TAB} />)
    await act(async () => {})
    expect(closeHubWorkspaceTab).not.toHaveBeenCalled()
    unmount()
    loadNoteMock.mockResolvedValue(null)
    render(<HubSharedNoteViewer tab={SAMPLE_TAB} />)
    await act(async () => {})
    expect(closeHubWorkspaceTab).toHaveBeenCalledWith(SAMPLE_TAB.id)
  })

  it("直接以 CodeEditor Live Preview 渲染笔记并保留顶部标题与元信息，停笔自动保存", async () => {
    vi.useFakeTimers()
    render(<HubSharedNoteViewer tab={SAMPLE_TAB} />)

    await act(async () => {
      await Promise.resolve()
    })

    const titleInput = screen.getByDisplayValue("架构笔记") as HTMLInputElement
    expect(titleInput.readOnly).toBe(false)
    expect(screen.getByDisplayValue("design")).toBeTruthy()
    expect(screen.getByText("sync")).toBeTruthy()
    expect(screen.getByText("v3")).toBeTruthy()

    const editor = screen.getByTestId("mock-code-editor") as HTMLTextAreaElement
    expect(editor.value).toBe("# 标题\n\n初始正文")
    expect(editor.dataset.readonly).toBe("false")
    expect(editor.dataset.lineNumbers).toBe("false")
    expect(editor.dataset.hasLivePreview).toBe("true")

    // 修改正文后 2s 自动保存并推进版本至 v4
    fireEvent.change(editor, { target: { value: "# 标题\n\n修改后的正文" } })
    expect(updateNoteMock).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })

    expect(updateNoteMock).toHaveBeenCalledTimes(1)
    expect(updateNoteMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "note_1",
        baseRev: 3,
        title: "架构笔记",
        markdown: "# 标题\n\n修改后的正文",
      })
    )
    expect(screen.getByText("v4")).toBeTruthy()
    expect(updateHubWorkspaceTabTitleMock).toHaveBeenCalledWith(
      "hub-note:note_1",
      "架构笔记"
    )
  })

  it("只读或离线状态下标题与编辑器均为只读且不触发自动保存", async () => {
    mockCanWrite = false
    mockOnline = false
    vi.useFakeTimers()
    render(<HubSharedNoteViewer tab={SAMPLE_TAB} />)

    await act(async () => {
      await Promise.resolve()
    })

    const titleInput = screen.getByDisplayValue("架构笔记") as HTMLInputElement
    const editor = screen.getByTestId("mock-code-editor") as HTMLTextAreaElement
    expect(titleInput.readOnly).toBe(true)
    expect(editor.dataset.readonly).toBe("true")
    expect(screen.getByText("design")).toBeTruthy()
    expect(screen.queryByRole("combobox")).toBeNull()
    expect(screen.getByText("offline")).toBeTruthy()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })
    expect(updateNoteMock).not.toHaveBeenCalled()
  })

  it("改目录失焦后按规范化路径保存，可选已有目录", async () => {
    vi.useFakeTimers()
    const { container } = render(<HubSharedNoteViewer tab={SAMPLE_TAB} />)
    await act(async () => {
      await Promise.resolve()
    })

    const options = [...container.querySelectorAll("datalist option")].map(
      (o) => (o as HTMLOptionElement).value
    )
    expect(options).toEqual(["design", "design/sync", "归档"])

    const folderInput = screen.getByDisplayValue("design") as HTMLInputElement
    // 打字过程中不保存
    fireEvent.change(folderInput, { target: { value: "design/s" } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })
    expect(updateNoteMock).not.toHaveBeenCalled()

    fireEvent.change(folderInput, { target: { value: " design\\新目录/ " } })
    fireEvent.blur(folderInput)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(updateNoteMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "note_1", folder: "design/新目录" })
    )
  })

  it("新建笔记可指定目录", async () => {
    vi.useFakeTimers()
    createNoteMock.mockResolvedValue({
      status: "applied",
      header: { id: "note_new", revision: 1 },
    })
    render(
      <HubSharedNoteViewer
        tab={{ ...SAMPLE_TAB, id: "hub-note:new", noteId: null }}
      />
    )
    const folderInput = screen.getByRole("combobox") as HTMLInputElement
    fireEvent.change(folderInput, { target: { value: "归档/2026" } })
    fireEvent.blur(folderInput)
    fireEvent.change(screen.getByPlaceholderText("titlePlaceholder"), {
      target: { value: "新笔记" },
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(createNoteMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "新笔记", folder: "归档/2026" })
    )
  })
})
