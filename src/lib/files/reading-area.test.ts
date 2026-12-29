import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useDeviceSnapshotStore, type Device } from "@/lib/devices"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { listReadingArea } from "@/lib/files/reading-area"
import { devicePath } from "@/lib/transport/device"
import { savePdfReadingPosition } from "@/lib/pdf/pdf-reading-position"
import { useReportedSelection } from "@/pointer/reported-selection"
import { useAppUiStore } from "@/stores/app-ui-store"
import {
  registerDocument,
  resetDocumentContextStore,
} from "@/stores/document-context-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"

const layout = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock("@/hooks/workspace/use-workspace-layout", () => ({
  readWorkspaceLayoutProjection: () => layout.current,
}))

const base = { folderId: 1, title: "t", description: null, loading: false }
const text = (id: string, isDirty = false) =>
  ({
    ...base,
    id,
    kind: "file",
    dataMode: "text",
    path: `/p/${id}.md`,
    content: `buffer ${id}`,
    isDirty,
  }) as unknown as FileWorkspaceTab
const page = {
  ...base,
  id: "browser:1",
  kind: "browser",
  path: null,
  url: "https://example.com/",
} as unknown as FileWorkspaceTab
const todo = {
  ...base,
  id: "todo:x",
  kind: "todo",
  todoId: "x",
  path: null,
} as unknown as FileWorkspaceTab

const active = () => listReadingArea().open.find((tab) => tab.active)
const byId = (id: string) => listReadingArea().open.find((tab) => tab.id === id)

function show(tabs: FileWorkspaceTab[], activeId: string | null) {
  useWorkspaceFileStore.setState({ fileTabs: tabs, activeFileTabId: activeId })
  layout.current = {
    mode: "fusion",
    activePane: "files",
    activeTabByPane: {
      files: activeId ? { kind: "file", id: activeId } : null,
      "files-split": null,
      conversation: null,
    },
  }
}

beforeEach(() => {
  resetDocumentContextStore()
  useReportedSelection.setState({ selection: null, lastSource: null })
  useAppUiStore.setState({ auxPanelOpen: true, mobileLayout: false })
})
afterEach(() => {
  document.body.innerHTML = ""
})

it("列出全部打开的标签并标出正在看的；切换后其余标签照样能读", () => {
  show([text("a"), page, todo], "a")
  expect(listReadingArea().open).toEqual([
    {
      id: "file:/p/a.md",
      kind: "file",
      title: "t",
      path: "/p/a.md",
      active: true,
    },
    {
      id: "browser:1",
      kind: "browser",
      title: "t",
      url: "https://example.com/",
    },
    { id: "todo:x", kind: "todo", title: "t" },
  ])
  show([text("a"), page, todo], "browser:1")
  expect(active()?.id).toBe("browser:1")
  expect(byId("file:/p/a.md")).not.toHaveProperty("active")
})

it("没有显示的标签不算正在看", () => {
  show([text("a")], "a")
  layout.current = { ...layout.current, activeTabByPane: { files: null } }
  expect(active()).toBeUndefined()
})

it("只有未保存的文件带正文，其余交给宿主读盘", () => {
  show([text("a"), text("b", true)], "a")
  expect(byId("file:/p/a.md")).not.toHaveProperty("content")
  expect(byId("file:/p/b.md")).toMatchObject({
    content: "buffer b",
    unsaved: true,
  })
})

it("别的设备上的文件给真实路径、设备名和已载入的正文", () => {
  useDeviceSnapshotStore.setState({
    devices: [{ id: 3, name: "vps" } as Device],
  })
  const remote = (id: string, loading: boolean) =>
    ({
      ...text(id),
      path: devicePath(3, `/srv/${id}.md`),
      loading,
    }) as FileWorkspaceTab
  show([remote("a", false), remote("b", true)], "a")
  const [a, b] = listReadingArea().open
  expect(a).toMatchObject({
    path: "/srv/a.md",
    device: "vps",
    content: "buffer a",
  })
  expect(b).toMatchObject({ path: "/srv/b.md", device: "vps" })
  expect(b).not.toHaveProperty("content")
})

it("未保存正文超长时截断并注明，不悄悄少给", () => {
  const big = { ...text("a", true), content: "x".repeat(2 * 1024 * 1024 + 1) }
  show([big as FileWorkspaceTab], "a")
  const got = active()
  expect(got?.content).toHaveLength(2 * 1024 * 1024)
  expect(got?.truncated).toBe(true)
})

it("没有文件的面板：先用登记的正文，否则读渲染出来的文字", () => {
  const panel = {
    ...base,
    id: "panel:x",
    kind: "expert",
    path: null,
  } as unknown as FileWorkspaceTab
  show([panel], "panel:x")
  document.body.innerHTML = `<div data-reading-tab="panel:x"><p>步骤一</p></div>`
  expect(active()?.content).toBe("步骤一")
  registerDocument({ id: "panel:x", kind: "expert", content: "完整内容" })
  expect(active()?.content).toBe("完整内容")
})

it("选区只跟着它所在的文件", () => {
  show([text("a"), text("b")], "a")
  useReportedSelection.setState({
    lastSource: {
      identity: { type: "file", path: "/p/a.md" },
      span: { unit: "lines", start: 2, end: 3 },
      excerpt: "picked",
    },
  })
  expect(active()?.selection).toEqual({
    text: "picked",
    location: "lines 2-3",
  })
  expect(byId("file:/p/b.md")).not.toHaveProperty("selection")
})

it("待办只带选区，正文由宿主自己取", () => {
  show([todo, text("a")], "todo:x")
  document.body.innerHTML = `<div data-reading-tab="todo:x">只渲染了一半</div>`
  const pick = (id: string) =>
    useReportedSelection.setState({
      lastSource: {
        identity: { type: "todo", id, title: "t" },
        span: { unit: "lines", start: 2, end: 2 },
        excerpt: "picked",
      },
    })
  pick("x")
  expect(active()).toEqual({
    id: "todo:x",
    kind: "todo",
    title: "t",
    active: true,
    selection: { text: "picked", location: "lines 2-2" },
  })
  pick("y")
  expect(active()).not.toHaveProperty("selection")
})

it("正在看的 PDF 带上停在哪一页，没在看的不带", () => {
  const pdf = {
    ...base,
    id: "pdf",
    kind: "file",
    dataMode: "resource",
    path: "/p/doc.pdf",
  } as unknown as FileWorkspaceTab
  const at = { page: 5, top: 0, left: 0, fitWidth: true, scale: 1 }
  show([pdf, text("a")], "pdf")
  expect(active()?.page).toBe(1)
  savePdfReadingPosition({ rootPath: "/p", path: "doc.pdf" }, at)
  show([pdf, text("a")], "pdf")
  expect(active()?.page).toBe(5)
  show([pdf, text("a")], "a")
  expect(byId("file:/p/doc.pdf")).not.toHaveProperty("page")
  localStorage.clear()
})
