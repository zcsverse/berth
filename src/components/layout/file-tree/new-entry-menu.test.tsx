import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { NewEntryMenuItem } from "@/components/layout/file-tree/file-tree-node"

const read = (path: string) =>
  readFileSync(resolve(process.cwd(), "src/components/layout", path), "utf8")

it("菜单里新建文件与目录，建在给定的目录下", async () => {
  const user = userEvent.setup()
  const onCreate = vi.fn()
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ContextMenu>
        <ContextMenuTrigger>tree</ContextMenuTrigger>
        <ContextMenuContent>
          <NewEntryMenuItem parent="src" onCreate={onCreate} />
        </ContextMenuContent>
      </ContextMenu>
    </NextIntlClientProvider>
  )
  const labels = en.Folder.fileTreeTab
  for (const [name, kind] of [
    [labels.newFile, "file"],
    [labels.newDirectory, "dir"],
  ]) {
    fireEvent.contextMenu(screen.getByText("tree"))
    screen.getByRole("menuitem", { name: labels.new }).focus()
    await user.keyboard("{ArrowRight}")
    fireEvent.click(await screen.findByRole("menuitem", { name }))
    expect(onCreate).toHaveBeenLastCalledWith("src", kind)
  }
})

it("文件、目录、空白处的菜单都有新建，侧栏顶栏没有", () => {
  const node = read("file-tree/file-tree-node.tsx")
  const tab = read("aux-panel/aux-panel-file-tree-tab.tsx")
  expect(node.match(/<NewEntryMenuItem/g)).toHaveLength(2)
  expect(tab.match(/<NewEntryMenuItem/g)).toHaveLength(1)
  expect(tab).not.toContain("SidebarHeaderButton")
})
