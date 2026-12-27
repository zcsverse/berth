import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, expect, it, vi } from "vitest"
import { FileTreeTab } from "@/components/layout/aux-panel/aux-panel-file-tree-tab"
import { fileTreeStateCache } from "@/components/layout/file-tree/file-tree-state-cache"
import en from "@/i18n/messages/en.json"
import { deleteFileTreeEntry } from "@/lib/api"
import { copyTextFromMenu } from "@/lib/utils"
import { useFileTreeClipboardStore } from "@/stores/file-tree-clipboard-store"

const mocks = vi.hoisted(() => {
  const file = (path: string) => ({
    kind: "file",
    path,
    name: path.split("/").pop(),
  })
  return {
    folder: { id: 1, path: "/p", name: "p" },
    actions: {
      closeFileTab: vi.fn(),
      handleFilesMissing: vi.fn(),
      openBranchDiff: vi.fn(),
      openFilePreview: vi.fn(async () => {}),
      openWorkingTreeDiff: vi.fn(),
    },
    state: {
      tree: [
        {
          kind: "dir",
          path: "src",
          name: "src",
          children: [file("src/a.ts"), file("src/b.ts")],
        },
        file("c.md"),
        file("d.md"),
      ],
      git: [],
      health: "healthy",
      seq: 1,
      error: null,
      requestResync: vi.fn(async () => {}),
      subscribeEnvelopes: () => () => {},
    },
  }
})
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: mocks.folder }),
}))
vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => mocks.actions,
}))
vi.mock("@/hooks/workspace/use-workspace-state-store", () => ({
  useWorkspaceStateStore: () => mocks.state,
}))
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  deleteFileTreeEntry: vi.fn(async () => {}),
}))
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  writeClipboardFiles: vi.fn(async () => {}),
}))
vi.mock("@/lib/utils", async (original) => ({
  ...(await original<typeof import("@/lib/utils")>()),
  copyTextFromMenu: vi.fn(async () => true),
}))

const row = (path: string) =>
  document.querySelector<HTMLElement>(`[data-tree-row-path="${path}"]`)!
const selected = () =>
  [...document.querySelectorAll('[role="treeitem"][aria-selected="true"]')].map(
    (item) =>
      (item.matches("[data-tree-row-path]")
        ? item
        : item.querySelector("[data-tree-row-path]")
      )?.getAttribute("data-tree-row-path")
  )
const menu = () =>
  screen.getAllByRole("menuitem").map((item) => item.textContent)

beforeEach(() => {
  vi.clearAllMocks()
  fileTreeStateCache.clear()
  Element.prototype.scrollIntoView = vi.fn()
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <FileTreeTab hideSearch />
    </NextIntlClientProvider>
  )
})

it("加选、连选只选中：不打开文件，不展开目录；普通点击回到单选", () => {
  fireEvent.click(row("c.md"))
  expect(mocks.actions.openFilePreview).toHaveBeenCalledTimes(1)
  fireEvent.click(row("src"), { ctrlKey: true })
  expect(selected()).toEqual(["src", "c.md"])
  expect(row("src/a.ts")).toBeNull()
  fireEvent.click(row("d.md"), { shiftKey: true })
  expect(selected()).toEqual(["src", "c.md", "d.md"])
  expect(mocks.actions.openFilePreview).toHaveBeenCalledTimes(1)

  fireEvent.click(row("src"))
  expect(selected()).toEqual(["src"])
  expect(row("src/a.ts")).not.toBeNull()
})

it("Shift+方向键连选，Esc 取消；Ctrl+C 复制全部选中的", () => {
  const tree = screen.getByRole("tree")
  fireEvent.click(row("c.md"))
  fireEvent.keyDown(tree, { key: "ArrowDown", shiftKey: true })
  expect(selected()).toEqual(["c.md", "d.md"])
  fireEvent.keyDown(tree, { key: "c", ctrlKey: true })
  expect(
    useFileTreeClipboardStore.getState().entries.map(({ absPath }) => absPath)
  ).toEqual(["/p/c.md", "/p/d.md"])
  fireEvent.keyDown(tree, { key: "Escape" })
  expect(selected()).toEqual(["d.md"])
})

it("在多选上右键作用于全部；在别的行上右键只对那一行", async () => {
  fireEvent.click(row("c.md"))
  fireEvent.click(row("d.md"), { ctrlKey: true })
  fireEvent.contextMenu(row("c.md"))
  expect(menu()).toEqual(["Copy 2 items", "Copy 2 paths", "Delete 2 items"])
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy 2 paths" }))
  await waitFor(() =>
    expect(copyTextFromMenu).toHaveBeenCalledWith("/p/c.md\n/p/d.md")
  )

  fireEvent.contextMenu(row("src"))
  expect(selected()).toEqual(["src"])
  expect(menu()).toContain("Rename")
})

it("一起删：目录选中时里面的不再单独删，失败的不影响其余", async () => {
  fireEvent.click(row("src"))
  fireEvent.click(row("src/a.ts"), { ctrlKey: true })
  fireEvent.click(row("c.md"), { ctrlKey: true })
  fireEvent.contextMenu(row("c.md"))
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete 2 items" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog.textContent).toContain("Delete these 2 items?")
  expect(
    [...dialog.querySelectorAll("li")].map((item) => item.textContent)
  ).toEqual(["src", "c.md"])

  vi.mocked(deleteFileTreeEntry).mockRejectedValueOnce(new Error("busy"))
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Delete" }))
  })
  expect(vi.mocked(deleteFileTreeEntry).mock.calls).toEqual([
    ["/p", "src"],
    ["/p", "c.md"],
  ])
  expect(mocks.actions.handleFilesMissing.mock.calls).toEqual([[["/p/c.md"]]])
})
