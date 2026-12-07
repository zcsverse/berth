import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"

const listBerthTasks = vi.fn()
const runtimeBridgeOperation = vi.fn()
const sendToAgent = vi.fn()

vi.mock("@/lib/agent/berth-tasks", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listBerthTasks: (...args: unknown[]) => listBerthTasks(...args),
}))

vi.mock("@/lib/runtime-bridge", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runtimeBridgeOperation: (...args: unknown[]) =>
    runtimeBridgeOperation(...args),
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
    runtimeBridgeOperation.mockResolvedValue({
      ok: true,
      result: {
        today: "2026-11-26",
        dir: "/tmp/personal",
        items: [],
      },
      meta: null,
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

  it("shows today's check-ins and reminders from built-in personal todos", async () => {
    const user = userEvent.setup()
    const daily = {
      id: "d",
      title: "Read 30 min",
      kind: "打卡",
      due: null,
      done: null,
      log: ["2026-11-25"],
      streak: 1,
      path: "/tmp/personal/d.md",
    }
    const reminder = {
      id: "r",
      title: "Reply to reviewers",
      kind: "提醒",
      due: "2026-11-26",
      done: null,
      log: [],
      streak: 0,
      path: "/tmp/personal/r.md",
    }
    runtimeBridgeOperation.mockResolvedValue({
      ok: true,
      result: {
        today: "2026-11-26",
        dir: "/tmp/personal",
        items: [daily, reminder],
      },
      meta: null,
    })
    renderConsole()
    expect(await screen.findByText("Read 30 min")).toBeVisible()
    expect(screen.getByText("🔥 1")).toBeVisible()
    expect(screen.getByText("2 left")).toBeVisible()
    await user.click(screen.getByRole("checkbox", { name: "Read 30 min" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.toggle",
          params: expect.objectContaining({ id: "d" }),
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
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.add",
          params: expect.objectContaining({
            kind: "none",
            title: "Renew",
            due: "2026-11-26",
          }),
        })
      )
    )
  })
})
