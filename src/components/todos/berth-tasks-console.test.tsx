import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"

const runtimeBridgeOperation = vi.fn()
const openTodoTab = vi.fn()
const openTodoCalendarTab = vi.fn()
const closeTodoTab = vi.fn()
const closeAllTodoTabs = vi.fn()

vi.mock("@/lib/runtime-bridge", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runtimeBridgeOperation: (...args: unknown[]) =>
    runtimeBridgeOperation(...args),
}))

vi.mock("./todo-workspace-tabs", () => ({
  openTodoTab: (...args: unknown[]) => openTodoTab(...args),
  openTodoCalendarTab: (...args: unknown[]) => openTodoCalendarTab(...args),
  closeTodoTab: (...args: unknown[]) => closeTodoTab(...args),
  closeAllTodoTabs: (...args: unknown[]) => closeAllTodoTabs(...args),
  updateTodoTabTitle: vi.fn(),
}))

import { SidebarHeader } from "@/components/layout/sidebar/sidebar-header"
import { BerthTasksConsole } from "./berth-tasks-console"
import { TodoCalendarTab } from "./todo-calendar-tab"
import { useTodoCalendarDay, useTodoSearch } from "./use-personal-todos"

function renderConsole() {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SidebarHeader title="To-do" />
      <BerthTasksConsole />
    </NextIntlClientProvider>
  )
}

describe("BerthTasksConsole", () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  beforeEach(() => {
    useTodoCalendarDay.setState({ day: null })
    useTodoSearch.setState({ query: null })
    runtimeBridgeOperation.mockResolvedValue({
      ok: true,
      result: {
        today: "2026-12-16",
        view: "today",
        items: [],
        readonly: false,
        generation: 1,
      },
      meta: null,
    })
  })

  it("creates a todo for today inline on Enter", async () => {
    const user = userEvent.setup()
    runtimeBridgeOperation.mockImplementation(async ({ method, params }) => {
      if (method === "personal.add") {
        return {
          ok: true,
          result: {
            id: "new-1",
            title: params.title,
            status: "open",
            due: params.due ?? null,
            schedule: null,
            last_run: null,
            project: null,
            markdown: "",
          },
          meta: null,
        }
      }
      return {
        ok: true,
        result: {
          today: "2026-12-16",
          view: params.view ?? "today",
          items: [],
          readonly: false,
          generation: 2,
        },
        meta: null,
      }
    })

    renderConsole()
    const input = await screen.findByPlaceholderText("New to-do")
    await user.type(input, "Fix sidebar lag{Enter}")

    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.add",
          params: expect.objectContaining({
            title: "Fix sidebar lag",
            due: "2026-12-16",
          }),
        })
      )
    )
  })

  it("opens todo directly in workspace tab on click and toggles status via personal.update", async () => {
    const user = userEvent.setup()
    runtimeBridgeOperation.mockResolvedValue({
      ok: true,
      result: {
        today: "2026-12-16",
        view: "today",
        readonly: false,
        generation: 1,
        items: [
          {
            id: "t-1",
            revision: 3,
            title: "Investigate crash",
            status: "open",
            due: "2026-12-16",
            schedule: null,
            last_run: { at: "2026-12-16T08:00:00Z", status: "failed" },
            project: null,
            markdown: "stack trace",
          },
        ],
      },
      meta: null,
    })

    renderConsole()
    const itemBtn = await screen.findByRole("button", {
      name: "Investigate crash",
    })
    expect(screen.getByLabelText("Failed")).toBeInTheDocument()

    await user.click(itemBtn)
    expect(openTodoTab).toHaveBeenCalledWith("t-1", "Investigate crash")
    expect(screen.queryByRole("dialog")).toBeNull()

    await user.click(
      screen.getByRole("checkbox", { name: "Investigate crash" })
    )
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({
            id: "t-1",
            status: "done",
          }),
        })
      )
    )
  })

  it("is one list: overdue, today, undated and recurring; other days stay on the calendar", async () => {
    const user = userEvent.setup()
    const todo = (id: string, extra: object) => ({
      id,
      title: id,
      status: "open",
      due: null,
      schedule: null,
      last_run: null,
      project: null,
      markdown: "",
      ...extra,
    })
    const response = {
      ok: true,
      result: {
        today: "2026-12-16",
        view: "all",
        items: [
          todo("Overdue bug", { due: "2026-12-15" }),
          todo("Today paper", { due: "2026-12-16" }),
          todo("Future plan", { due: "2026-12-18" }),
          todo("Open note", {}),
          todo("Daily check", {
            schedule: { kind: "daily", at: "09:00", enabled: true },
          }),
          todo("Finished task", { status: "done" }),
        ],
      },
      meta: null,
    }
    runtimeBridgeOperation.mockImplementation(async ({ method, params }) => {
      if (method === "personal.update")
        response.result.items = response.result.items.map((item) =>
          item.id === params.id ? { ...item, status: params.status } : item
        )
      return response
    })
    const { rerender } = renderConsole()
    expect(await screen.findByText("Overdue bug")).toBeVisible()
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)
    ).toEqual(["Overdue", "Today", "No date", "Recurring"])
    expect(screen.getByText("Today paper")).toBeVisible()
    expect(screen.getByText("Open note")).toBeVisible()
    expect(screen.getByText("Daily check")).toBeVisible()
    expect(screen.queryByText("Future plan")).toBeNull()
    expect(screen.queryByRole("tab")).toBeNull()

    expect(screen.queryByText("Finished task")).toBeNull()
    expect(screen.queryByRole("button", { name: /Completed/ })).toBeNull()

    // 勾掉没有日期的：先留着能取消，离开侧栏后不再列出
    await user.click(screen.getByRole("checkbox", { name: "Open note" }))
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Open note" })).toBeChecked()
    )
    const show = (surfaceActive: boolean) =>
      rerender(
        <NextIntlClientProvider locale="en" messages={en}>
          <SidebarHeader title="To-do" />
          <BerthTasksConsole surfaceActive={surfaceActive} />
        </NextIntlClientProvider>
      )
    show(false)
    show(true)
    expect(screen.queryByText("Open note")).toBeNull()
  })

  it("shows each day's to-dos on the calendar; writing in a day adds there, dropping reschedules", async () => {
    const user = userEvent.setup()
    const todo = (id: string, title: string, due: string, status = "open") => ({
      id,
      title,
      status,
      due,
      schedule: null,
      last_run: null,
      project: null,
      markdown: "",
    })
    const items = [
      todo("u1", "Unit 1", "2026-12-17"),
      todo("u2", "Unit 2", "2026-12-18"),
      todo("u0", "Unit 0", "2026-12-15", "done"),
    ]
    runtimeBridgeOperation.mockImplementation(async ({ params }) => ({
      ok: true,
      result: {
        today: "2026-12-16",
        view: params.view ?? "all",
        items,
      },
      meta: null,
    }))
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <SidebarHeader title="To-do" />
        <div data-testid="list">
          <BerthTasksConsole />
        </div>
        <div data-testid="calendar">
          <TodoCalendarTab visible />
        </div>
      </NextIntlClientProvider>
    )
    const list = within(screen.getByTestId("list"))
    const calendar = within(screen.getByTestId("calendar"))
    const cell = (ymd: string) =>
      calendar.getByRole("button", { name: ymd }).parentElement!
    expect(await calendar.findByText("December 2026")).toBeVisible()
    await waitFor(() => expect(cell("2026-12-17")).toHaveTextContent("Unit 1"))
    expect(cell("2026-12-15")).toHaveTextContent("Unit 0")

    // 点格子空白处直接写；回车接着写下一条，点别处存下并收起
    const added = () =>
      runtimeBridgeOperation.mock.calls
        .filter(([arg]) => arg.method === "personal.add")
        .map(([{ params }]) => [params.title, params.due])
    const input = () => calendar.queryByRole("textbox", { name: "New to-do" })
    await user.click(cell("2026-12-18"))
    expect(input()).toHaveFocus()
    expect(await list.findByText("Unit 2")).toBeVisible()
    expect(list.queryByText("Unit 1")).toBeNull()
    await user.keyboard("Paper{Enter}")
    expect(input()).toHaveValue("")
    await user.keyboard("Notes")
    await user.click(cell("2026-12-19"))
    expect(added()).toEqual([
      ["Paper", "2026-12-18"],
      ["Notes", "2026-12-18"],
    ])
    expect(cell("2026-12-19")).toContainElement(input())
    await user.keyboard("Never mind{Escape}")
    expect(input()).toBeNull()
    expect(added()).toHaveLength(2)

    // 没存上的字留在格子里
    const respond = runtimeBridgeOperation.getMockImplementation()!
    runtimeBridgeOperation.mockImplementation(async (arg) =>
      arg.method === "personal.add"
        ? { ok: false, error: { message: "offline" } }
        : respond(arg)
    )
    await user.click(cell("2026-12-19"))
    await user.keyboard("Keep me{Enter}")
    await waitFor(() => expect(input()).toHaveValue("Keep me"))
    await user.keyboard("{Escape}")
    runtimeBridgeOperation.mockImplementation(respond)

    const store = new Map<string, string>()
    const dataTransfer = {
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? "",
      get types() {
        return [...store.keys()]
      },
    }
    fireEvent.dragStart(calendar.getByRole("button", { name: "Unit 2" }), {
      dataTransfer,
    })
    fireEvent.dragOver(cell("2026-12-21"), { dataTransfer })
    fireEvent.drop(cell("2026-12-21"), { dataTransfer })
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({ id: "u2", due: "2026-12-21" }),
        })
      )
    )

    // 点条目是打开它，不改变选中的日子，也不开始写
    await user.click(calendar.getByRole("button", { name: "Unit 1" }))
    expect(openTodoTab).toHaveBeenCalledWith("u1", "Unit 1")
    expect(useTodoCalendarDay.getState().day).toBe("2026-12-19")
    expect(input()).toBeNull()

    await user.click(calendar.getByRole("button", { name: "Today" }))
    expect(useTodoCalendarDay.getState().day).toBeNull()
  })

  it("searches to-dos, finished ones too; nothing is listed before typing", async () => {
    const user = userEvent.setup()
    const todo = (id: string, extra: object) => ({
      id,
      title: id,
      status: "open",
      due: null,
      schedule: null,
      last_run: null,
      project: null,
      markdown: "",
      ...extra,
    })
    runtimeBridgeOperation.mockResolvedValue({
      ok: true,
      result: {
        today: "2026-12-16",
        view: "all",
        items: [
          todo("Read DNS paper", { due: "2026-12-16" }),
          todo("Old DNS lesson", { status: "done", due: "2025-11-02" }),
          todo("Groceries", {}),
        ],
      },
      meta: null,
    })
    renderConsole()
    expect(await screen.findByText("Groceries")).toBeVisible()

    await user.click(screen.getByRole("button", { name: "Search" }))
    expect(screen.getByRole("textbox", { name: "Search" })).toHaveFocus()
    expect(screen.queryAllByRole("listitem")).toEqual([])

    await user.keyboard("dns")
    expect(screen.getByText("Read DNS paper")).toBeVisible()
    expect(screen.getByText("Old DNS lesson")).toBeVisible()
    expect(screen.getByText("2025-11-02")).toBeVisible()
    expect(screen.queryByText("Groceries")).toBeNull()

    await user.keyboard("{Escape}")
    expect(screen.getByText("Groceries")).toBeVisible()
  })

  it("opens the calendar from the sidebar, again after it was closed", async () => {
    const user = userEvent.setup()
    renderConsole()
    await user.click(screen.getByRole("button", { name: "Calendar" }))
    await user.click(screen.getByRole("button", { name: "Calendar" }))
    expect(openTodoCalendarTab).toHaveBeenCalledTimes(2)
  })

  it("coalesces single quick-add refresh to one personal.list call", async () => {
    const user = userEvent.setup()
    runtimeBridgeOperation.mockImplementation(async ({ method, params }) => {
      if (method === "personal.add") {
        return {
          ok: true,
          result: {
            id: "new-once",
            title: params.title,
            status: "open",
            due: params.due ?? null,
            schedule: null,
            last_run: null,
            project: null,
            markdown: "",
          },
          meta: null,
        }
      }
      return {
        ok: true,
        result: {
          today: "2026-12-16",
          view: params.view ?? "today",
          items: [],
          readonly: false,
          generation: 1,
        },
        meta: null,
      }
    })

    renderConsole()
    const input = await screen.findByPlaceholderText("New to-do")
    await waitFor(() =>
      expect(
        runtimeBridgeOperation.mock.calls.filter(
          ([arg]) => arg.method === "personal.list"
        )
      ).toHaveLength(1)
    )
    runtimeBridgeOperation.mockClear()

    await user.type(input, "Single refresh{Enter}")
    await waitFor(() =>
      expect(
        runtimeBridgeOperation.mock.calls.filter(
          ([arg]) => arg.method === "personal.list"
        )
      ).toHaveLength(1)
    )
    expect(
      runtimeBridgeOperation.mock.calls.filter(
        ([arg]) => arg.method === "personal.add"
      )
    ).toHaveLength(1)
  })
})
