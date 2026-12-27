import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { FileWorkspaceTabItem } from "./file-workspace-tab-item"

function renderTab(tab: Partial<FileWorkspaceTab>) {
  const onPin = vi.fn()
  const noop = () => {}
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <FileWorkspaceTabItem
        tab={{ id: "t", folderId: 1, ...tab } as FileWorkspaceTab}
        active={false}
        onSwitch={noop}
        onClose={noop}
        onCloseOthers={noop}
        onCloseToRight={noop}
        onPin={onPin}
        dragRef={{ kind: "file", id: "t" }}
        onMoveToGroup={noop}
      />
    </NextIntlClientProvider>
  )
  return {
    onPin,
    pin: screen.queryByRole("img", { name: en.Folder.tabs.pinGlobal }),
    dot: container.querySelector("[data-status-dot]"),
  }
}

it.each([
  [
    "固定的文件",
    { kind: "file", lifetime: "global", pinnedByUser: true },
    true,
  ],
  ["知识库原件", { kind: "file", lifetime: "global" }, false],
  ["普通文件", { kind: "file", lifetime: "project" }, false],
  ["本来就到处都在的网页", { kind: "browser", lifetime: "global" }, false],
  ["本来就到处都在的待办", { kind: "todo", lifetime: "global" }, false],
] as const)("%s：图钉只标固定的文件，都没有圆点", (_name, tab, pinned) => {
  const view = renderTab({ title: "a.ts", ...tab } as Partial<FileWorkspaceTab>)
  expect(view.pin !== null).toBe(pinned)
  expect(view.dot).toBeNull()
})

it("双击标签不改固定状态", () => {
  const { onPin } = renderTab({
    title: "a.ts",
    kind: "file",
  } as Partial<FileWorkspaceTab>)
  fireEvent.doubleClick(screen.getByRole("tab"))
  expect(onPin).not.toHaveBeenCalled()
})
