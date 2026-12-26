import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"

const runtimeBridgeOperation = vi.fn()
const openTodoTab = vi.fn()
const closeTodoTab = vi.fn()
const closeAllTodoTabs = vi.fn()

vi.mock("@/lib/runtime-bridge", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runtimeBridgeOperation: (...args: unknown[]) =>
    runtimeBridgeOperation(...args),
}))

vi.mock("./todo-workspace-tabs", () => ({
  openTodoTab: (...args: unknown[]) => openTodoTab(...args),
  closeTodoTab: (...args: unknown[]) => closeTodoTab(...args),
  closeAllTodoTabs: (...args: unknown[]) => closeAllTodoTabs(...args),
  updateTodoTabTitle: vi.fn(),
}))

import { SidebarHeader } from "@/components/layout/sidebar/sidebar-header"
import { BerthTasksConsole } from "./berth-tasks-console"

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
    localStorage.removeItem("berth.todo.view")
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

  it("shows only Today, Scheduled, All views with no legacy UI or Hand to Agent button", async () => {
    renderConsole()
    expect(screen.getByRole("tab", { name: "Today" })).toBeVisible()
    expect(screen.getByRole("tab", { name: "Scheduled" })).toBeVisible()
    expect(screen.getByRole("tab", { name: "All" })).toBeVisible()
    expect(screen.queryByRole("tab", { name: "Items" })).toBeNull()
    expect(screen.queryByRole("tab", { name: "Archive" })).toBeNull()
    expect(screen.queryByText("Check-ins")).toBeNull()
    expect(screen.queryByText("Hand to Agent")).toBeNull()
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.list",
          params: expect.objectContaining({ view: "today" }),
        })
      )
    )
  })

  it("creates a todo inline on Enter with today due in Today view and no due in All view", async () => {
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

    await user.click(screen.getByRole("tab", { name: "All" }))
    await user.type(input, "Random idea{Enter}")

    await waitFor(() => {
      const addCalls = runtimeBridgeOperation.mock.calls.filter(
        ([arg]) => arg.method === "personal.add"
      )
      const second = addCalls[addCalls.length - 1]?.[0]
      expect(second?.params?.title).toBe("Random idea")
      expect(second?.params?.due).toBeUndefined()
    })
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

  it("groups Scheduled view into Overdue, dates, and Recurring, and collapses Completed in All view", async () => {
    const user = userEvent.setup()
    runtimeBridgeOperation.mockImplementation(async ({ params }) => {
      if (params.view === "scheduled") {
        return {
          ok: true,
          result: {
            today: "2026-12-16",
            view: "scheduled",
            items: [
              {
                id: "ov",
                title: "Overdue bug",
                status: "open",
                due: "2026-12-15",
                schedule: null,
                last_run: null,
                project: null,
                markdown: "",
              },
              {
                id: "fut",
                title: "Future plan",
                status: "open",
                due: "2026-12-18",
                schedule: null,
                last_run: null,
                project: null,
                markdown: "",
              },
              {
                id: "rec",
                title: "Daily check",
                status: "open",
                due: null,
                schedule: { kind: "daily", at: "09:00", enabled: true },
                last_run: null,
                project: null,
                markdown: "",
              },
            ],
          },
          meta: null,
        }
      }
      if (params.view === "all") {
        return {
          ok: true,
          result: {
            today: "2026-12-16",
            view: "all",
            items: [
              {
                id: "o1",
                title: "Open note",
                status: "open",
                due: null,
                schedule: null,
                last_run: null,
                project: null,
                markdown: "",
              },
              {
                id: "d1",
                title: "Finished task",
                status: "done",
                due: null,
                schedule: null,
                last_run: null,
                project: null,
                markdown: "",
              },
            ],
          },
          meta: null,
        }
      }
      return {
        ok: true,
        result: { today: "2026-12-16", view: "today", items: [] },
        meta: null,
      }
    })

    renderConsole()
    await user.click(screen.getByRole("tab", { name: "Scheduled" }))
    expect(await screen.findByText("Overdue")).toBeVisible()
    expect(screen.getByText("Overdue bug")).toBeVisible()
    expect(screen.getByText("2026-12-18")).toBeVisible()
    expect(screen.getByText("Future plan")).toBeVisible()
    expect(screen.getByText("Recurring")).toBeVisible()
    expect(screen.getByText("Daily check")).toBeVisible()

    await user.click(screen.getByRole("tab", { name: "All" }))
    expect(await screen.findByText("Open note")).toBeVisible()
    expect(screen.queryByText("Finished task")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Completed (1)" }))
    expect(screen.getByText("Finished task")).toBeVisible()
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
