import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SetCurrentDocumentContextRequest } from "@/lib/types"
import type { WorkspaceLayoutProjection } from "@/lib/workspace/workspace-layout-projection"
import type {
  BrowserWorkspaceTab,
  DevicesWorkspaceTab,
  FileWorkspaceTab,
  HubNoteWorkspaceTab,
  TextFileWorkspaceTab,
  TranscriptWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import {
  buildHubNoteTabId,
  buildTranscriptTabId,
  DEVICES_TAB_ID,
} from "@/lib/files/file-workspace-tab"
import { resolveWorkspaceTabContext } from "@/lib/files/workspace-context-registry"
import {
  WORKSPACE_PANES,
  workspaceTabRefEqual,
} from "@/lib/workspace/workspace-pane-model"
import type {
  WorkspacePane,
  WorkspaceTabRef,
} from "@/lib/workspace/workspace-tab-placement"
import { SETTINGS_GLOBAL_TAB_ID } from "@/lib/workspace/settings-tab"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useGroupWorkspaceStore } from "@/stores/group-workspace-store"
import { useTabStore, type TabItem } from "@/stores/tab-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import {
  registerDocument,
  useDocumentContextStore,
} from "@/stores/document-context-store"
import { useReportedSelection } from "@/pointer/reported-selection"
import { WorkspaceCurrentSelection } from "./workspace-current-selection"

const mocks = vi.hoisted(() => ({
  layout: null as WorkspaceLayoutProjection | null,
  isMobile: false,
  settingsOpen: false,
  setCurrentDocumentContext: vi.fn<
    (request: SetCurrentDocumentContextRequest) => Promise<void>
  >(async () => {}),
  setCurrentWorkspaceTerminal: vi.fn(async () => {}),
  /** 每次上报附带的客户端标记，单独记录，其余断言只看业务字段。 */
  clients: [] as {
    clientId?: string
    clientHidden?: boolean
    clientFocused?: boolean
  }[],
}))

vi.mock("@/lib/platform", () => ({ isDesktop: () => true }))
vi.mock("@/lib/api", () => ({
  setCurrentDocumentContext: ({
    clientId,
    clientHidden,
    clientFocused,
    ...request
  }: SetCurrentDocumentContextRequest) => {
    mocks.clients.push({ clientId, clientHidden, clientFocused })
    return mocks.setCurrentDocumentContext(request)
  },
  setCurrentWorkspaceTerminal: (
    terminalId: string | null,
    visibleIds: string[],
    client?: { clientId: string; clientHidden: boolean; clientFocused: boolean }
  ) => {
    mocks.clients.push({ ...client })
    return (
      mocks.setCurrentWorkspaceTerminal as unknown as (
        ...args: unknown[]
      ) => Promise<void>
    )(terminalId, visibleIds)
  },
}))
vi.mock("@/hooks/workspace/use-workspace-layout", () => ({
  useWorkspaceLayoutProjection: () => mocks.layout,
}))
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mocks.isMobile,
}))
vi.mock("@/contexts/settings-workspace-context", () => ({
  useSettingsWorkspace: () => ({ isOpen: mocks.settingsOpen }),
}))

/** 默认是未保存缓冲（查看器会带上正文）；`isDirty=false` 表示由宿主读源文件。 */
function textTab(
  id: string,
  content: string,
  isDirty = true
): TextFileWorkspaceTab {
  return {
    id,
    kind: "file",
    dataMode: "text",
    previewKind: "text",
    folderId: 1,
    title: id,
    description: null,
    path: `/synthetic/${id}.txt`,
    content,
    savedContent: isDirty ? "saved" : content,
    isDirty,
    language: "plaintext",
    loading: false,
    saveState: "idle",
    saveError: null,
    etag: null,
    mtimeMs: null,
    readonly: false,
    lineEnding: "none",
  }
}

function fileRef(tab: FileWorkspaceTab): WorkspaceTabRef {
  return { kind: "file", id: tab.id, type: tab.kind }
}

function terminalTab(terminalId: string): TabItem {
  return { id: `${terminalId}-tab`, kind: "terminal", terminalId } as TabItem
}

function primaryRef(tab: TabItem): WorkspaceTabRef {
  return { kind: "primary", id: tab.id, type: tab.kind }
}

type ByPane<T> = Partial<Record<WorkspacePane, T>>

function selectLayout(
  {
    activePane = "files",
    activeTabByPane: activeInput = {},
    fileTabsByPane: fileInput = {},
    primaryTabsByPane: primaryInput = {},
    ...overrides
  }: Omit<
    Partial<WorkspaceLayoutProjection>,
    "activeTabByPane" | "fileTabsByPane" | "primaryTabsByPane"
  > & {
    activeTabByPane?: ByPane<WorkspaceTabRef | null>
    fileTabsByPane?: ByPane<FileWorkspaceTab[]>
    primaryTabsByPane?: ByPane<TabItem[]>
  },
  activeFileTabId: string | null = null
) {
  const activeTabByPane: Record<WorkspacePane, WorkspaceTabRef | null> = {
    files: null,
    "files-split": null,
    conversation: null,
    ...activeInput,
  }
  const fileTabsByPane: Record<WorkspacePane, FileWorkspaceTab[]> = {
    files: [],
    "files-split": [],
    conversation: [],
    ...fileInput,
  }
  const primaryTabsByPane: Record<WorkspacePane, TabItem[]> = {
    files: [],
    "files-split": [],
    conversation: [],
    ...primaryInput,
  }
  const tabsByPane: Record<WorkspacePane, WorkspaceTabRef[]> = {
    files: [],
    "files-split": [],
    conversation: [],
  }
  for (const pane of WORKSPACE_PANES) {
    tabsByPane[pane] = [
      ...fileTabsByPane[pane].map(fileRef),
      ...primaryTabsByPane[pane].map(primaryRef),
    ]
  }
  mocks.layout = {
    mode: "fusion",
    splitActive: tabsByPane["files-split"].length > 0,
    activePane,
    placement: {},
    activeWorkspaceTab: activeTabByPane[activePane],
    activeTabByPane,
    tabsByPane,
    orderedTabsByPane: tabsByPane,
    orderedWorkspaceTabs: WORKSPACE_PANES.flatMap((pane) => tabsByPane[pane]),
    fileTabsByPane,
    primaryTabsByPane,
    globalTabs: [],
    paneForTab: (tab) =>
      WORKSPACE_PANES.find((pane) =>
        tabsByPane[pane].some((candidate) =>
          workspaceTabRefEqual(candidate, tab)
        )
      ) ?? "conversation",
    dragging: null,
    dragOverPane: null,
    dragInsertIndex: null,
    ...overrides,
  }
  const primaryTabs = WORKSPACE_PANES.flatMap((pane) => primaryTabsByPane[pane])
  useTabStore.setState({ tabs: primaryTabs, rawTabs: primaryTabs })
  useWorkspaceFileStore.setState({
    fileTabs: WORKSPACE_PANES.flatMap((pane) => fileTabsByPane[pane]),
    activeFileTabId,
  })
  // 模拟查看器：激活的文件按 file-workspace-panel 的规则登记（未保存才带正文）。
  const active = WORKSPACE_PANES.flatMap((pane) => fileTabsByPane[pane]).find(
    (tab) => tab.id === activeFileTabId
  )
  useDocumentContextStore.setState({
    current: active?.path ? { document: documentFor(active) } : null,
  })
}

function documentFor(tab: FileWorkspaceTab) {
  if (tab.kind === "file" && "content" in tab) {
    return {
      id: `file:${tab.path}`,
      kind: tab.previewKind,
      title: tab.title,
      path: tab.path,
      content: tab.isDirty ? tab.content : null,
    }
  }
  return {
    id: `file:${tab.path}`,
    kind: "preview" in tab ? tab.preview.kind : tab.kind,
    title: tab.title,
    path: tab.path,
    content: null,
  }
}

/** 模拟查看器经 pointer 上报的选区。 */
function pointAt(
  path: string,
  selection: { text: string; startLine: number; endLine: number } | null
) {
  useReportedSelection.setState({
    selection: null,
    lastSource: selection
      ? {
          identity: { type: "file", path },
          span: {
            unit: "lines",
            start: selection.startLine,
            end: selection.endLine,
          },
          excerpt: selection.text,
        }
      : null,
  })
}

function selectFile(tab: FileWorkspaceTab | null) {
  selectLayout(
    {
      activeTabByPane: { files: tab ? fileRef(tab) : null, conversation: null },
      fileTabsByPane: { files: tab ? [tab] : [], conversation: [] },
    },
    tab?.id ?? null
  )
}

function selectTerminal(terminalId: string) {
  const tab = terminalTab(terminalId)
  selectLayout({
    activePane: "conversation",
    activeTabByPane: { files: null, conversation: primaryRef(tab) },
    primaryTabsByPane: { files: [], conversation: [tab] },
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  useReportedSelection.setState({ selection: null, lastSource: null })
  mocks.isMobile = false
  mocks.settingsOpen = false
  mocks.clients.length = 0
  mocks.setCurrentDocumentContext.mockReset()
  mocks.setCurrentDocumentContext.mockImplementation(async () => {})
  mocks.setCurrentWorkspaceTerminal.mockReset()
  mocks.setCurrentWorkspaceTerminal.mockImplementation(async () => {})
  useAppUiStore.setState({ auxPanelOpen: true })
  useGroupWorkspaceStore.setState({ emptyMember: null })
  useTabStore.setState({ tabs: [], rawTabs: [] })
  selectFile(null)
  useWorkspaceFileStore.setState({ previewFileTabIds: new Set() })
})

afterEach(async () => {
  cleanup()
  await flush()
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  })
  vi.useRealTimers()
  mocks.setCurrentDocumentContext.mockReset()
  mocks.setCurrentWorkspaceTerminal.mockReset()
})

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

it("选区增量绑定已提交的正文；编辑防抖期间选中则立即提交匹配的新正文", async () => {
  const tab = textTab("draft", "let a = 1")
  selectFile(tab)
  render(<WorkspaceCurrentSelection />)
  await flush()
  const revision = mocks.setCurrentDocumentContext.mock.calls[0][0].revision
  expect(revision).toBeTruthy()
  act(() => pointAt(tab.path, { text: "a", startLine: 1, endLine: 1 }))
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "text",
    title: "draft",
    path: tab.path,
    revision,
    selection: { text: "a", location: "1:1" },
  })
  act(() => pointAt(tab.path, null))
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "text",
    title: "draft",
    path: tab.path,
    revision,
    clearSelection: true,
  })
  act(() => {
    selectFile(textTab("draft", "let b = 2", true))
    pointAt(tab.path, { text: "b", startLine: 1, endLine: 1 })
  })
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "text",
    title: "draft",
    path: tab.path,
    revision: expect.any(String),
    content: "let b = 2",
    selection: { text: "b", location: "1:1" },
  })
  expect(
    mocks.setCurrentDocumentContext.mock.calls.at(-1)?.[0].revision
  ).not.toBe(revision)
})

it("宿主丢失缓冲后自动补交一次正文和当前选区", async () => {
  const file = textTab("recover", "unsaved", true)
  selectFile(file)
  render(<WorkspaceCurrentSelection />)
  await flush()
  const send = mocks.setCurrentDocumentContext
  send.mockRejectedValueOnce({
    code: "snapshot_unavailable",
    message: "workspace editor buffer changed",
  })
  act(() => pointAt(file.path, { text: "saved", startLine: 1, endLine: 1 }))
  await flush()
  expect(send).toHaveBeenCalledTimes(3)
  expect(send.mock.calls[1][0].content).toBeUndefined()
  expect(send.mock.calls[2][0]).toEqual({
    ...send.mock.calls[1][0],
    content: "unsaved",
  })
  send.mockRejectedValueOnce({ code: "permission_denied", message: "denied" })
  act(() => pointAt(file.path, null))
  await flush()
  expect(send).toHaveBeenCalledTimes(4)
})

it("clean 文件只交元数据由宿主读源文件，dirty 缓冲带正文，空缓冲也是有效快照", async () => {
  const tab = textTab("notes", "clean-from-GUI", false)
  selectFile(tab)
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "text",
    title: "notes",
    path: tab.path,
    clearContent: true,
    revision: expect.any(String),
  })
  act(() => selectFile(textTab("notes", "unsaved", true)))
  view.rerender(<WorkspaceCurrentSelection />)
  await flush(179)
  expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(1)
  await flush(1)
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ content: "unsaved" })
  )
  act(() => selectFile(textTab("empty", "", true)))
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: "/synthetic/empty.txt", content: "" })
  )
})

it.each(["md", "html"])(
  "%s 预览复用已有 GUI 源文本，切换源码不清空或重复提交",
  async (extension) => {
    const tab: TextFileWorkspaceTab = {
      ...textTab("preview", "unsaved-source", true),
      path: `/synthetic/preview.${extension}`,
      previewKind: "text",
    }
    selectFile(tab)
    useWorkspaceFileStore.setState({ previewFileTabIds: new Set([tab.id]) })
    const view = render(<WorkspaceCurrentSelection />)
    await flush()
    expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
      kind: "text",
      title: "preview",
      path: tab.path,
      content: "unsaved-source",
      revision: expect.any(String),
    })

    act(() => useWorkspaceFileStore.setState({ previewFileTabIds: new Set() }))
    view.rerender(<WorkspaceCurrentSelection />)
    await flush()
    expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(1)
  }
)

it.each(["pdf", "office", "image"] as const)(
  "%s 资源预览只交元数据，正文由宿主按需抽取",
  async (kind) => {
    const base = textTab("resource", "not-source")
    selectFile({
      id: base.id,
      kind: "file",
      dataMode: "resource",
      preview:
        kind === "image"
          ? { kind, revision: 1, blob: null }
          : { kind, revision: 1 },
      folderId: base.folderId,
      title: base.title,
      description: null,
      path: `/synthetic/resource.${kind}`,
      loading: false,
      saveState: "idle",
      saveError: null,
      readonly: true,
    })
    render(<WorkspaceCurrentSelection />)
    await flush()
    expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
      kind,
      title: "resource",
      path: `/synthetic/resource.${kind}`,
      clearContent: true,
      revision: expect.any(String),
    })
  }
)

it("PDF 选区按页上报", async () => {
  const base = textTab("paper", "")
  const path = "/synthetic/paper.pdf"
  selectFile({
    id: base.id,
    kind: "file",
    dataMode: "resource",
    preview: { kind: "pdf", revision: 1 },
    folderId: base.folderId,
    title: base.title,
    description: null,
    path,
    loading: false,
    saveState: "idle",
    saveError: null,
    readonly: true,
  })
  render(<WorkspaceCurrentSelection />)
  await flush()
  act(() =>
    useReportedSelection.setState({
      lastSource: {
        identity: { type: "file", path },
        span: { unit: "page", page: 3 },
        excerpt: "abstract",
      },
    })
  )
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({
      path,
      selection: { text: "abstract", location: "page:3" },
    })
  )
})

it("中心文件与辅助终端并排时，切到终端保留实际宿主中的 dirty 缓冲", async () => {
  const file = textTab("split", "unsaved-split", true)
  const terminal = terminalTab("split-terminal")
  const layout = {
    activeTabByPane: {
      files: fileRef(file),
      conversation: primaryRef(terminal),
    },
    fileTabsByPane: { files: [file], conversation: [] },
    primaryTabsByPane: { files: [], conversation: [terminal] },
  }
  selectLayout(layout, file.id)
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: file.path, content: "unsaved-split" })
  )
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(null, [
    "split-terminal",
  ])

  act(() => selectLayout({ ...layout, activePane: "conversation" }, file.id))
  view.rerender(<WorkspaceCurrentSelection />)
  await flush(200)
  expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(1)
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(
    "split-terminal",
    ["split-terminal"]
  )
})

it("切回辅助终端时立即提交防抖中的未保存缓冲", async () => {
  const file = textTab("pending", "saved")
  const terminal = terminalTab("right")
  function show(tab: TextFileWorkspaceTab, activePane: WorkspacePane) {
    selectLayout(
      {
        activePane,
        activeTabByPane: {
          files: fileRef(tab),
          conversation: primaryRef(terminal),
        },
        fileTabsByPane: { files: [tab] },
        primaryTabsByPane: { conversation: [terminal] },
      },
      tab.id
    )
  }
  show(file, "files")
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  const dirty = textTab("pending", "draft", true)
  act(() => show(dirty, "files"))
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(1)
  act(() => show(dirty, "conversation"))
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ content: "draft" })
  )
  await flush(200)
  expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(2)
})

it.each([null, "closed"])(
  "实际文件宿主的 activeFileTabId 为 %s 时，不按 pane 的首项猜文件",
  async (activeFileTabId) => {
    const first = textTab("first", "not-rendered-first")
    const second = textTab("second", "not-rendered-second")
    selectLayout(
      {
        activeTabByPane: {
          files: fileRef(first),
          conversation: fileRef(second),
        },
        fileTabsByPane: { files: [first], conversation: [second] },
      },
      activeFileTabId
    )
    render(<WorkspaceCurrentSelection />)
    await flush()
    expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
      kind: "",
      clear: true,
    })
  }
)

it("两个 tab 组都显示文件时，只提交 activeFileTabId 那一个", async () => {
  const rendered = textTab("rendered", "actual-source")
  const unrendered = textTab("unrendered", "must-not-publish")
  selectLayout(
    {
      activePane: "conversation",
      activeTabByPane: {
        files: fileRef(rendered),
        conversation: fileRef(unrendered),
      },
      fileTabsByPane: { files: [rendered], conversation: [unrendered] },
    },
    rendered.id
  )
  render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: rendered.path, content: "actual-source" })
  )
  expect(mocks.setCurrentDocumentContext).not.toHaveBeenCalledWith(
    expect.objectContaining({ content: "must-not-publish" })
  )
})

it("同 pane 的终端盖住文件时只提交终端，不提交被盖住的 activeFileTabId", async () => {
  const file = textTab("covered", "must-not-publish")
  const terminal = terminalTab("focused-terminal")
  selectLayout(
    {
      activeTabByPane: { files: primaryRef(terminal), conversation: null },
      fileTabsByPane: { files: [file], conversation: [] },
      primaryTabsByPane: { files: [terminal], conversation: [] },
    },
    file.id
  )
  render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).not.toHaveBeenCalledWith(
    expect.objectContaining({ path: file.path })
  )
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(
    "focused-terminal",
    ["focused-terminal"]
  )
})

it("文件拖到辅助面板后，按它所在 tab 组的显示状态提交", async () => {
  const file = textTab("moved", "moved-source")
  const terminal = terminalTab("center-terminal")
  selectLayout(
    {
      activePane: "conversation",
      activeTabByPane: {
        files: primaryRef(terminal),
        conversation: fileRef(file),
      },
      fileTabsByPane: { files: [], conversation: [file] },
      primaryTabsByPane: { files: [terminal], conversation: [] },
    },
    file.id
  )
  render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: file.path, content: "moved-source" })
  )
})

it("组内切换文件时立即换快照", async () => {
  const first = textTab("first", "first-source")
  const second = textTab("second", "second-source")
  const fileTabsByPane = { files: [first, second], conversation: [] }
  selectLayout(
    {
      activeTabByPane: { files: fileRef(first), conversation: null },
      fileTabsByPane,
    },
    first.id
  )
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  act(() =>
    selectLayout(
      {
        activeTabByPane: { files: fileRef(second), conversation: null },
        fileTabsByPane,
      },
      second.id
    )
  )
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: second.path, content: "second-source" })
  )
})

it.each(["closed", "out-of-scope", "loading"])(
  "文件 %s 后即使 activeFileTabId 尚未清理也不能继续提交",
  async (boundary) => {
    const file = textTab("old", "old-source")
    selectFile(file)
    const view = render(<WorkspaceCurrentSelection />)
    await flush()
    act(() => {
      selectLayout(
        {
          activeTabByPane: { files: fileRef(file), conversation: null },
          fileTabsByPane: {
            files: boundary === "loading" ? [{ ...file, loading: true }] : [],
            conversation: [],
          },
        },
        file.id
      )
      if (boundary === "out-of-scope") {
        useWorkspaceFileStore.setState({ fileTabs: [file] })
      }
    })
    view.rerender(<WorkspaceCurrentSelection />)
    await flush()
    expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
      kind: "",
      clear: true,
    })
  }
)

it("关闭宿主当前文件后不猜另一个文件，等待实际 activeFileTabId 更新", async () => {
  const first = textTab("first", "first-source")
  const second = textTab("second", "second-source")
  const layout = {
    activeTabByPane: { files: fileRef(first), conversation: null },
  }
  selectLayout(
    { ...layout, fileTabsByPane: { files: [first, second], conversation: [] } },
    second.id
  )
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  act(() =>
    selectLayout(
      { ...layout, fileTabsByPane: { files: [first], conversation: [] } },
      second.id
    )
  )
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "",
    clear: true,
  })
  act(() =>
    selectLayout(
      { ...layout, fileTabsByPane: { files: [first], conversation: [] } },
      first.id
    )
  )
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: first.path })
  )
})

it("Settings 实际遮盖中栏文件时清空，即使文件仍 mounted", async () => {
  const file = textTab("behind-settings", "must-hide")
  const settings = { kind: "global" as const, id: SETTINGS_GLOBAL_TAB_ID }
  const layout = {
    activeTabByPane: { files: fileRef(file), conversation: null },
    globalTabs: [settings],
    fileTabsByPane: { files: [file], conversation: [] },
  }
  mocks.settingsOpen = true
  selectLayout(layout, file.id)
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: file.path })
  )

  act(() =>
    selectLayout(
      {
        ...layout,
        activeTabByPane: { files: settings, conversation: null },
      },
      file.id
    )
  )
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "",
    clear: true,
  })
  act(() => selectLayout(layout, file.id))
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: file.path })
  )
})

it("移动端只在实际挂载文件宿主的分支提交", async () => {
  const file = textTab("mobile", "mobile-source")
  const terminal = terminalTab("focused-terminal")
  const layout = {
    activeTabByPane: {
      files: fileRef(file),
      conversation: primaryRef(terminal),
    },
    fileTabsByPane: { files: [file], conversation: [] },
    primaryTabsByPane: { files: [], conversation: [terminal] },
  }
  mocks.isMobile = true
  selectLayout({ ...layout, activePane: "conversation" }, file.id)
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "",
    clear: true,
  })
  act(() => {
    useAppUiStore.setState({ auxPanelOpen: false })
    selectLayout({ ...layout, activePane: "files" }, file.id)
  })
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: file.path, content: "mobile-source" })
  )
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(null, [])
})

it("回到文件时原终端仍可见即可协作，收起面板立即解绑", async () => {
  selectTerminal("synthetic-terminal")
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(
    "synthetic-terminal",
    ["synthetic-terminal"]
  )
  act(() => {
    const file = textTab("focused", "source")
    const terminal = terminalTab("synthetic-terminal")
    selectLayout(
      {
        activeTabByPane: {
          files: fileRef(file),
          conversation: primaryRef(terminal),
        },
        fileTabsByPane: { files: [file], conversation: [] },
        primaryTabsByPane: { files: [], conversation: [terminal] },
      },
      file.id
    )
  })
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(null, [
    "synthetic-terminal",
  ])
  act(() => useAppUiStore.setState({ auxPanelOpen: false }))
  await flush()
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(null, [])
})

it("从未聚焦过的终端只要正在旁边显示，也上报为可协作", async () => {
  const file = textTab("reading", "source")
  const terminal = terminalTab("launched-terminal")
  selectLayout(
    {
      activeTabByPane: {
        files: fileRef(file),
        conversation: primaryRef(terminal),
      },
      fileTabsByPane: { files: [file], conversation: [] },
      primaryTabsByPane: { files: [], conversation: [terminal] },
    },
    file.id
  )
  render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(null, [
    "launched-terminal",
  ])
})

it("辅助面板收起时，被盖住的终端不算当前", async () => {
  selectTerminal("covered-terminal")
  render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(
    "covered-terminal",
    ["covered-terminal"]
  )
  act(() => useAppUiStore.setState({ auxPanelOpen: false }))
  await flush()
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(null, [])
})

it("移动端辅助面板盖住主区时，主区文件不算当前", async () => {
  const file = textTab("under-sheet", "source")
  mocks.isMobile = true
  useAppUiStore.setState({ auxPanelOpen: false })
  selectFile(file)
  render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: file.path })
  )
  act(() => useAppUiStore.setState({ auxPanelOpen: true }))
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "",
    clear: true,
  })
})

it("切选与隐藏立即清空，旧防抖不得反写；OS 失焦不清空", async () => {
  selectFile(textTab("one", "before"))
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  act(() => selectFile(textTab("one", "stale", true)))
  view.rerender(<WorkspaceCurrentSelection />)
  act(() => selectFile(null))
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  await flush(200)
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "",
    clear: true,
  })
  expect(mocks.setCurrentDocumentContext).not.toHaveBeenCalledWith(
    expect.objectContaining({ content: "stale" })
  )

  act(() => selectFile(textTab("two", "visible")))
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  const calls = mocks.setCurrentDocumentContext.mock.calls.length
  act(() => window.dispatchEvent(new Event("blur")))
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(calls)
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "hidden",
  })
  act(() => document.dispatchEvent(new Event("visibilitychange")))
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "",
    clear: true,
  })
})

it("每次上报带同一客户端 id，页面隐藏时标记 clientHidden 交给宿主裁决", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true)
  selectFile(textTab("one", "source"))
  render(<WorkspaceCurrentSelection />)
  await flush()
  const ids = new Set(mocks.clients.map((client) => client.clientId))
  expect(ids.size).toBe(1)
  expect([...ids][0]).toBeTruthy()
  expect(mocks.clients.every((client) => client.clientHidden === false)).toBe(
    true
  )
  expect(mocks.clients.every((client) => client.clientFocused === true)).toBe(
    true
  )
  focus.mockReturnValue(false)
  mocks.clients.length = 0
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "hidden",
  })
  act(() => document.dispatchEvent(new Event("visibilitychange")))
  await flush()
  expect(mocks.clients.length).toBeGreaterThan(0)
  expect(mocks.clients.every((client) => client.clientHidden === true)).toBe(
    true
  )
  expect(mocks.clients.every((client) => client.clientFocused === false)).toBe(
    true
  )
  focus.mockRestore()
})

it("并排时 OS blur 保留两种投影，页面隐藏清空、再次显示恢复", async () => {
  const file = textTab("visible", "visible-source")
  const terminal = terminalTab("visible-terminal")
  selectLayout(
    {
      activePane: "conversation",
      activeTabByPane: {
        files: fileRef(file),
        conversation: primaryRef(terminal),
      },
      fileTabsByPane: { files: [file], conversation: [] },
      primaryTabsByPane: { files: [], conversation: [terminal] },
    },
    file.id
  )
  render(<WorkspaceCurrentSelection />)
  await flush()
  act(() => window.dispatchEvent(new Event("blur")))
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(1)
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenCalledTimes(1)

  act(() => window.dispatchEvent(new Event("pagehide")))
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "",
    clear: true,
  })
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(null, [])

  act(() => window.dispatchEvent(new Event("pageshow")))
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: file.path, content: "visible-source" })
  )
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(
    "visible-terminal",
    ["visible-terminal"]
  )
})

it("终端聚焦时文件 setter 在途，旧正文提交不得覆盖后来实际显示的文件", async () => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  mocks.setCurrentDocumentContext.mockImplementationOnce(() => pending)
  const oldFile = textTab("old", "old-source")
  const newFile = textTab("new", "new-source")
  const terminal = terminalTab("focused-terminal")
  const showFile = (file: TextFileWorkspaceTab) =>
    selectLayout(
      {
        activePane: "conversation",
        activeTabByPane: {
          files: fileRef(file),
          conversation: primaryRef(terminal),
        },
        fileTabsByPane: { files: [file], conversation: [] },
        primaryTabsByPane: { files: [], conversation: [terminal] },
      },
      file.id
    )
  showFile(oldFile)
  const view = render(<WorkspaceCurrentSelection />)
  try {
    await flush()
    expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(1)
    act(() =>
      showFile({ ...oldFile, content: "queued-old-source", isDirty: true })
    )
    view.rerender(<WorkspaceCurrentSelection />)
    await flush(180)
    expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(1)
    act(() => showFile(newFile))
    view.rerender(<WorkspaceCurrentSelection />)
    await flush()
  } finally {
    release()
    await flush()
  }
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: newFile.path, content: "new-source" })
  )
  expect(mocks.setCurrentDocumentContext).not.toHaveBeenCalledWith(
    expect.objectContaining({ content: "queued-old-source" })
  )
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenCalledTimes(1)
})

it.each(["file", "terminal"] as const)(
  "隐藏时在途 %s setter 完成后仍必须清空选择",
  async (kind) => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    if (kind === "file") {
      mocks.setCurrentDocumentContext.mockImplementationOnce(() => pending)
      selectFile(textTab("old", "unsaved"))
    } else {
      mocks.setCurrentWorkspaceTerminal.mockImplementationOnce(() => pending)
      selectTerminal("old-terminal")
    }
    const setter =
      kind === "file"
        ? mocks.setCurrentDocumentContext
        : mocks.setCurrentWorkspaceTerminal
    const view = render(<WorkspaceCurrentSelection />)
    try {
      await flush()
      expect(setter).toHaveBeenCalledTimes(1)
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      })
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      await flush()
      expect(setter).toHaveBeenCalledTimes(1)
    } finally {
      release()
      await flush()
    }
    if (kind === "file")
      expect(setter).toHaveBeenLastCalledWith({
        kind: "",
        clear: true,
      })
    else expect(setter).toHaveBeenLastCalledWith(null, [])
    view.unmount()
  }
)

it("旧工作区卸载后，迟到的清空不会覆盖新工作区缓冲", async () => {
  let releaseFirst!: () => void
  const first = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  mocks.setCurrentDocumentContext.mockImplementationOnce(() => first)
  selectFile(textTab("old", "previous"))
  const oldView = render(<WorkspaceCurrentSelection />)
  await flush()
  oldView.unmount()

  selectFile(textTab("new", "current"))
  const newView = render(<WorkspaceCurrentSelection />)
  await flush()
  releaseFirst()
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "text",
    title: "new",
    path: "/synthetic/new.txt",
    content: "current",
    revision: expect.any(String),
  })
  newView.unmount()
})

it("旧工作区卸载后，迟到的终端清空不会覆盖新终端", async () => {
  let releaseFirst!: () => void
  const first = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  mocks.setCurrentWorkspaceTerminal.mockImplementationOnce(() => first)
  selectTerminal("old-terminal")
  const oldView = render(<WorkspaceCurrentSelection />)
  await flush()
  oldView.unmount()

  selectTerminal("new-terminal")
  const newView = render(<WorkspaceCurrentSelection />)
  await flush()
  releaseFirst()
  await flush()
  expect(mocks.setCurrentWorkspaceTerminal).toHaveBeenLastCalledWith(
    "new-terminal",
    ["new-terminal"]
  )
  newView.unmount()
})

it("放行 browser / hub-note / transcript / non-document 上报，切 tab 时正确清理且不串页", async () => {
  const browserTab: BrowserWorkspaceTab = {
    id: "browser:1",
    kind: "browser",
    url: "https://example.com/guide",
    folderId: null,
    title: "Guide",
    description: null,
    path: null,
    loading: false,
    saveState: "idle",
    saveError: null,
    readonly: true,
  }
  const hubNoteTab: HubNoteWorkspaceTab = {
    id: buildHubNoteTabId("note-9"),
    kind: "hub-note",
    noteId: "note-9",
    folderId: null,
    title: "Team Note",
    description: null,
    path: null,
    loading: false,
    saveState: "idle",
    saveError: null,
    readonly: true,
  }
  const transcriptTab: TranscriptWorkspaceTab = {
    id: buildTranscriptTabId(77),
    kind: "transcript",
    conversationId: 77,
    agentType: "claude_code",
    folderId: 1,
    title: "Debug session",
    description: null,
    path: null,
    loading: false,
    saveState: "idle",
    saveError: null,
    readonly: true,
  }
  const devicesTab: DevicesWorkspaceTab = {
    id: DEVICES_TAB_ID,
    kind: "devices",
    folderId: null,
    title: "Devices",
    description: null,
    path: null,
    loading: false,
    saveState: "idle",
    saveError: null,
    readonly: true,
  }

  // 1. browser tab 上报 url 与页面正文
  selectFile(browserTab)
  registerDocument({
    ...resolveWorkspaceTabContext(browserTab).document,
    content: "Rendered guide body",
  })
  const view = render(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "browser",
    title: "Guide",
    url: "https://example.com/guide",
    content: "Rendered guide body",
    revision: expect.any(String),
  })

  // 2. 切到 hub-note 时若 store 还是旧 browser 文档，先清空不串页；登记后立即上报
  act(() => {
    selectFile(hubNoteTab)
    useDocumentContextStore.setState({
      current: {
        document: {
          ...resolveWorkspaceTabContext(browserTab).document,
          content: "Stale browser body",
        },
      },
    })
  })
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "",
    clear: true,
  })

  act(() => {
    registerDocument({
      id: "hub-note:note-9",
      kind: "hub-note",
      title: "Team Note",
      path: null,
      url: null,
      mime: "text/markdown",
      content: "# Shared markdown",
      revision: "2",
    })
  })
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "hub-note",
    title: "Team Note",
    mime: "text/markdown",
    content: "# Shared markdown",
    revision: expect.any(String),
  })

  // 3. 切到 transcript tab
  act(() => {
    selectFile(transcriptTab)
    registerDocument({
      id: "transcript:77",
      kind: "transcript",
      title: "Debug session",
      path: null,
      url: null,
      mime: "text/markdown",
      content: "# Debug session\nTurns: 4",
      revision: "1:4",
    })
  })
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "transcript",
    title: "Debug session",
    mime: "text/markdown",
    content: "# Debug session\nTurns: 4",
    revision: expect.any(String),
  })

  // 4. 切到 devices (non-document) tab
  act(() => {
    selectFile(devicesTab)
    registerDocument(resolveWorkspaceTabContext(devicesTab).document)
  })
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "non-document",
    title: "Devices",
    clearContent: true,
    revision: expect.any(String),
  })

  // 5. 关闭 tab 后立即清空
  act(() => selectFile(null))
  view.rerender(<WorkspaceCurrentSelection />)
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith({
    kind: "",
    clear: true,
  })
  view.unmount()
})

it("浏览器 URL 选区按 url 匹配上报，不同 URL 不串选区", async () => {
  const browserTab: BrowserWorkspaceTab = {
    id: "browser:2",
    kind: "browser",
    url: "https://example.com/article",
    folderId: null,
    title: "Article",
    description: null,
    path: null,
    loading: false,
    saveState: "idle",
    saveError: null,
    readonly: true,
  }
  selectFile(browserTab)
  registerDocument({
    ...resolveWorkspaceTabContext(browserTab).document,
    mime: "text/markdown",
    content: "# Article\n\nBody paragraph",
    revision: "1",
  })
  const view = render(<WorkspaceCurrentSelection />)
  await flush()

  // 不同 URL 的选区不会串到当前网页
  act(() =>
    useReportedSelection.setState({
      lastSource: {
        identity: { type: "url", url: "https://example.com/other" },
        excerpt: "wrong page",
      },
    })
  )
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenCalledTimes(1)

  // 同 URL 的网页划选增量上报
  act(() =>
    useReportedSelection.setState({
      lastSource: {
        identity: {
          type: "url",
          url: "https://example.com/article",
          title: "Article",
        },
        excerpt: "Body paragraph",
      },
    })
  )
  await flush()
  expect(mocks.setCurrentDocumentContext).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: "browser",
      url: "https://example.com/article",
      selection: { text: "Body paragraph", location: undefined },
    })
  )
  view.unmount()
})
