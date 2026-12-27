import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, expect, it, vi } from "vitest"
import messages from "@/i18n/messages/zh-CN.json"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useTabStore } from "@/stores/tab-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { WorkspaceTabStrip } from "./workspace-tab-strip"

const closeFileTab = vi.hoisted(() => vi.fn())
vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => ({
    closeFileTab,
    closeOtherFileTabs: vi.fn(),
  }),
}))

const file = (id: string, kind: string, extra: object) =>
  ({
    id,
    kind,
    title: id,
    description: null,
    folderId: null,
    path: null,
    ...extra,
  }) as never

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
  useWorkspaceFileStore.getState().reset()
})

const show = () =>
  render(
    <NextIntlClientProvider locale="zh-CN" messages={messages}>
      <WorkspaceTabStrip pane="files" />
    </NextIntlClientProvider>
  )

/** tab 条从左到右：tab 写 id，细线写 `|`。 */
const layout = () =>
  [
    ...document.querySelectorAll(
      "[data-file-tab-id], [data-workspace-tab-section-line]"
    ),
  ].map((el) => el.getAttribute("data-file-tab-id") ?? "|")

it("本来就是全局的在最左，细线隔开；只有一边时没有细线", () => {
  const doc = file("文件", "file", { lifetime: "project" })
  const pinned = file("固定", "file", {
    lifetime: "global",
    pinnedByUser: true,
  })
  const web = file("网页", "browser", { lifetime: "global" })
  useWorkspaceFileStore.getState().setFileTabs([doc, pinned, web])
  show()
  expect(layout()).toEqual(["网页", "|", "文件", "固定"])
  act(() => useWorkspaceFileStore.getState().setFileTabs([doc, pinned]))
  expect(layout()).toEqual(["文件", "固定"])
  act(() => useWorkspaceFileStore.getState().setFileTabs([web]))
  expect(layout()).toEqual(["网页"])
})

it("主栏的列表也列出辅助面板的终端，选中会展开面板", () => {
  const terminal = {
    id: "t1",
    kind: "terminal",
    terminalId: "term-1",
    title: "跑测试",
    folderId: null,
    isPinned: true,
  } as never
  useTabStore.setState({ tabs: [terminal], rawTabs: [terminal] })
  useAppUiStore.setState({ auxPanelOpen: false })
  useWorkspaceFileStore
    .getState()
    .setFileTabs([file("文件", "file", { lifetime: "project" })])
  show()
  fireEvent.click(screen.getByLabelText("全部标签"))
  fireEvent.click(screen.getByRole("option", { name: /跑测试/ }))
  expect(useAppUiStore.getState().auxPanelOpen).toBe(true)
})

it("关闭右侧跳过全局标签，只剩全局的时不可点", async () => {
  useTabStore.setState({ tabs: [], rawTabs: [] })
  const web = file("网页", "browser", { lifetime: "global" })
  const todo = file("待办", "todo", { lifetime: "global" })
  const doc = file("文件", "file", { lifetime: "project" })
  const pinned = file("固定", "file", {
    lifetime: "global",
    pinnedByUser: true,
  })
  useWorkspaceFileStore.getState().setFileTabs([web, todo, doc, pinned])
  show()
  const item = async (title: string) => {
    fireEvent.contextMenu(screen.getByRole("tab", { name: new RegExp(title) }))
    return screen.findByRole("menuitem", { name: "关闭右侧" })
  }
  expect(await item("文件")).toHaveAttribute("data-disabled")
  fireEvent.keyDown(document.activeElement!, { key: "Escape" })
  fireEvent.click(await item("网页"))
  await vi.waitFor(() => expect(closeFileTab).toHaveBeenCalled())
  expect(closeFileTab.mock.calls).toEqual([["文件"]])
})
