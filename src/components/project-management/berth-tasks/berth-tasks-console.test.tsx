import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"

const listBerthTasks = vi.fn()
const runPluginAction = vi.fn()
const sendToAgent = vi.fn()

vi.mock("@/lib/agent/berth-tasks", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listBerthTasks: (...args: unknown[]) => listBerthTasks(...args),
}))

vi.mock("@/lib/plugins/plugin-views", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runPluginAction: (...args: unknown[]) => runPluginAction(...args),
}))
vi.mock("@/hooks/use-send-to-agent", () => ({
  useSendToAgent: () => ({ send: sendToAgent }),
}))

import { BerthTasksConsole } from "./berth-tasks-console"

function renderConsole() {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <BerthTasksConsole folderId={7} />
    </NextIntlClientProvider>
  )
}

describe("BerthTasksConsole", () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  beforeEach(() => {
    localStorage.removeItem("berth.todo.tab")
    runPluginAction.mockResolvedValue({
      today: "2026-11-26",
      todos: [],
      todayItems: [],
      planned: [],
    })
    listBerthTasks.mockResolvedValue({
      ok: true,
      result: { tasks: [], diagnostics: [], truncated: false },
      meta: null,
    })
  })

  it("loads tasks directly for the space without an enable step", async () => {
    renderConsole()
    await waitFor(() => expect(listBerthTasks).toHaveBeenCalledWith(7))
    expect(screen.queryByText("Tasks unavailable")).toBeNull()
  })

  it("shows an error box when listing tasks fails", async () => {
    listBerthTasks.mockResolvedValueOnce({
      ok: false,
      error: { kind: "project", message: "not in space", method: "task.list" },
    })
    localStorage.setItem("berth.todo.tab", "items")
    renderConsole()
    expect(await screen.findByText("not in space")).toBeInTheDocument()
  })

  it("shows today's check-ins and reminders from the todos plugin", async () => {
    const user = userEvent.setup()
    const daily = {
      id: "d",
      title: "Read 30 min",
      repeat: "daily",
      due: null,
      done: null,
      log: ["2026-11-25"],
      streak: 1,
    }
    const reminder = {
      id: "r",
      title: "Reply to reviewers",
      repeat: "none",
      due: "2026-11-26",
      done: null,
      log: [],
    }
    runPluginAction.mockResolvedValue({
      today: "2026-11-26",
      todos: [daily, reminder],
      todayItems: [daily, reminder],
      planned: [],
    })
    renderConsole()
    expect(await screen.findByText("Read 30 min")).toBeVisible()
    expect(screen.getByText("🔥 1")).toBeVisible()
    expect(screen.getByText("2 left")).toBeVisible()
    await user.click(screen.getByRole("checkbox", { name: "Read 30 min" }))
    await waitFor(() =>
      expect(runPluginAction).toHaveBeenCalledWith(
        expect.objectContaining({
          plugin: "todos",
          script: "ui/api.js",
          input: expect.objectContaining({ action: "toggle", id: "d" }),
        })
      )
    )
    await user.click(screen.getByRole("button", { name: "Hand to Agent" }))
    expect(sendToAgent).toHaveBeenCalledWith(
      expect.stringContaining("Reply to reviewers")
    )
    await user.click(screen.getByRole("button", { name: "Add a reminder" }))
    await user.type(
      screen.getAllByLabelText("Remind me to…")[0],
      "Renew{Enter}"
    )
    await waitFor(() =>
      expect(runPluginAction).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            action: "add",
            repeat: "none",
            title: "Renew",
            due: "2026-11-26",
          }),
        })
      )
    )
  })
})
