import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  changed: vi.fn(),
  open: vi.fn(),
}))
vi.mock("@/lib/todos/personal-todos", () => ({
  addPersonalTodo: (...args: unknown[]) => mocks.add(...args),
  notifyPersonalTodosChanged: (...args: unknown[]) => mocks.changed(...args),
}))
vi.mock(
  "@/components/project-management/berth-tasks/todo-workspace-tabs",
  () => ({ openTodoTab: (...args: unknown[]) => mocks.open(...args) })
)
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { id: 7, path: "/p", name: "p" } }),
}))
vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => ({ openFilePreview: vi.fn() }),
}))

import { NewFileButton } from "./file-workspace-tab-bar"

const labels = en.Folder.fileTreeTab.createDialog

beforeEach(() => vi.clearAllMocks())

it("新建菜单的「待办」建一条真正的待办并打开它；没写标题时不建", async () => {
  mocks.add.mockResolvedValue({ id: "t-1", title: "Buy ink" })
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <NewFileButton />
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByRole("button", { name: labels.newFile }))
  fireEvent.click(await screen.findByText(labels.todo))
  expect(mocks.add).not.toHaveBeenCalled()

  const input = screen.getByPlaceholderText(labels.todoPlaceholder)
  fireEvent.change(input, { target: { value: " Buy ink " } })
  await act(async () => fireEvent.submit(input.closest("form")!))
  expect(mocks.add).toHaveBeenCalledWith({ title: "Buy ink" })
  expect(mocks.changed).toHaveBeenCalledWith({ type: "changed", id: "t-1" })
  expect(mocks.open).toHaveBeenCalledWith("t-1", "Buy ink")
})
