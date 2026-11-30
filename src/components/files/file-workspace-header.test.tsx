import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FileTabActionBar, FileWorkspaceHeader } from "./file-workspace-header"
import {
  FileTabButton,
  FileViewerRuntimeProvider,
  FileViewerToolbar,
} from "./file-viewer-runtime"
import { TabStripActionsSlot } from "@/components/tabs/workspace-tab-strip"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { Crosshair } from "lucide-react"
import { openPath } from "@/lib/platform"
import type { ReactNode } from "react"

const env = vi.hoisted(() => ({ remote: false }))
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
vi.mock("@/hooks/use-appearance", () => ({
  useEditorFont: () => ({
    editorWordWrap: false,
    setEditorWordWrap: vi.fn(),
  }),
}))
vi.mock("@/hooks/use-send-to-agent", () => ({
  useSendToAgent: () => ({ label: "sendToAgent", sendFile: vi.fn() }),
}))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  openPath: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isDesktop: () => true,
  isRemoteBrowser: () => env.remote,
}))

function makeTextTab(path: string, readonly = false): FileWorkspaceTab {
  return {
    kind: "file",
    dataMode: "text",
    previewKind: path.endsWith(".html") ? "html" : "markdown",
    id: `file:${path}`,
    folderId: null,
    title: path.split("/").pop() ?? path,
    description: null,
    path,
    language: "markdown",
    content: "",
    savedContent: "",
    isDirty: false,
    etag: null,
    mtimeMs: null,
    loading: false,
    saveState: "idle",
    saveError: null,
    readonly,
    lineEnding: "lf",
  }
}

function makePdfTab(): FileWorkspaceTab {
  return {
    kind: "file",
    dataMode: "resource",
    id: "file:/repo/a.pdf",
    folderId: null,
    title: "a.pdf",
    description: null,
    path: "/repo/a.pdf",
    loading: false,
    saveState: "idle",
    saveError: null,
    preview: { kind: "pdf", revision: 0 },
    readonly: true,
  }
}

/** 与 WorkspacePaneContent 相同的拼装：tab 栏槽位 + 可见宿主的操作条 + 工具栏行 + 页面。 */
function Surface({
  tab,
  children,
}: {
  tab: FileWorkspaceTab
  children?: ReactNode
}) {
  useWorkspaceFileStore.getState().insertFileTab(tab)
  return (
    <>
      <div data-testid="tab-strip">
        <TabStripActionsSlot pane="files" />
      </div>
      <FileViewerRuntimeProvider tabId={tab.id}>
        <FileTabActionBar pane="files" />
        <FileWorkspaceHeader />
        {children}
      </FileViewerRuntimeProvider>
    </>
  )
}

// Radix 菜单在 pointerdown 时打开
const openMenu = () =>
  fireEvent.pointerDown(screen.getByLabelText("moreActions"), {
    button: 0,
    ctrlKey: false,
  })

const toolbarRow = (container: HTMLElement) =>
  container.querySelector<HTMLElement>("[data-file-viewer-toolbar]")!

beforeEach(() => useWorkspaceFileStore.getState().reset())
afterEach(() => {
  cleanup()
  useWorkspaceFileStore.getState().reset()
})

describe("阅读区工具栏约定", () => {
  it("页面不放工具栏内容时，工具栏行为空（empty:hidden 不占位）", () => {
    const { container } = render(<Surface tab={makeTextTab("/repo/a.md")} />)
    const row = toolbarRow(container)
    expect(row.className).toContain("empty:hidden")
    expect(row.childNodes).toHaveLength(0)
  })

  it("FileViewerToolbar 的内容进入工具栏行", () => {
    const { container } = render(
      <Surface tab={makeTextTab("/repo/a.md")}>
        <FileViewerToolbar>
          <span>page controls</span>
        </FileViewerToolbar>
      </Surface>
    )
    expect(toolbarRow(container).textContent).toBe("page controls")
  })

  it("FileTabButton 出现在 tab 栏右侧，页面自己处理点击", () => {
    const onClick = vi.fn()
    render(
      <Surface tab={makeTextTab("/repo/a.md")}>
        <FileTabButton
          icon={Crosshair}
          label="grab"
          onClick={onClick}
          pressed
        />
      </Surface>
    )
    const button = screen.getByLabelText("grab")
    expect(screen.getByTestId("tab-strip").contains(button)).toBe(true)
    expect(button.getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("不可见的宿主（没有 FileTabActionBar）不往 tab 栏放按钮", () => {
    const tab = makeTextTab("/repo/a.md")
    useWorkspaceFileStore.getState().insertFileTab(tab)
    render(
      <>
        <TabStripActionsSlot pane="files" />
        <FileViewerRuntimeProvider tabId={tab.id}>
          <FileTabButton icon={Crosshair} label="grab" onClick={() => {}} />
        </FileViewerRuntimeProvider>
      </>
    )
    expect(screen.queryByLabelText("grab")).toBeNull()
  })

  it("通用操作全部收在「⋯」里，tab 栏上只有一个按钮", async () => {
    const tab = makeTextTab("/repo/a.md")
    render(<Surface tab={tab} />)
    const strip = screen.getByTestId("tab-strip")
    expect(strip.querySelectorAll("button")).toHaveLength(1)
    openMenu()
    expect(await screen.findByText("sendToAgent")).toBeTruthy()
    expect(screen.getByText("textZoom")).toBeTruthy()
    expect(screen.getByText("wordWrap")).toBeTruthy()
    fireEvent.click(screen.getByText("startEditing"))
    expect(useWorkspaceFileStore.getState().editingFileTabIds.has(tab.id)).toBe(
      true
    )
  })

  it("只读文本没有编辑项；HTML 声明了 sourcePreview 才有预览切换", async () => {
    const view = render(<Surface tab={makeTextTab("/repo/a.md", true)} />)
    openMenu()
    await screen.findByText("sendToAgent")
    expect(screen.queryByText("startEditing")).toBeNull()
    expect(screen.queryByText("preview")).toBeNull()
    view.unmount()

    render(<Surface tab={makeTextTab("/repo/index.html")} />)
    openMenu()
    expect(await screen.findByText("preview")).toBeTruthy()
  })

  it("远程浏览器（手机）不给外部打开：打开的会是宿主机上的应用", async () => {
    env.remote = true
    render(<Surface tab={makePdfTab()} />)
    openMenu()
    expect(await screen.findByText("sendToAgent")).toBeTruthy()
    expect(screen.queryByText("openExternal")).toBeNull()
    env.remote = false
  })

  it("PDF：菜单里有发给 Agent 与外部打开（用文件绝对路径），没有文本缩放", async () => {
    render(<Surface tab={makePdfTab()} />)
    openMenu()
    expect(await screen.findByText("sendToAgent")).toBeTruthy()
    expect(screen.queryByText("startEditing")).toBeNull()
    expect(screen.queryByText("textZoom")).toBeNull()
    fireEvent.click(screen.getByText("openExternal"))
    expect(openPath).toHaveBeenCalledWith("/repo/a.pdf")
  })
})
