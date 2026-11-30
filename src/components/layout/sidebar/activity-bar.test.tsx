import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { ActivityBar } from "@/components/layout/sidebar/activity-bar"
import { useSidebarViewStore } from "@/components/layout/sidebar/views"
import { useWorkbenchLayout } from "@/hooks/workspace/use-workbench-layout"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { id: 7, path: "/p" } }),
}))
vi.mock("@/lib/agent/berth-tasks", () => ({
  listBerthTasks: () =>
    Promise.resolve({
      ok: true,
      result: {
        tasks: [
          { id: "a", status: "in_progress", archived: false },
          { id: "b", status: "in_progress", archived: true },
          { id: "c", status: "planning", archived: false },
          { id: "d", status: "in_progress", archived: false },
        ],
      },
    }),
}))

function Selected() {
  return <output>{useWorkbenchLayout().selected.settings}</output>
}

const settingsOpen = () =>
  useWorkspaceLayoutStore
    .getState()
    .globalTabs.some((tab) => tab.id === "settings")

describe("ActivityBar settings mode", () => {
  it("keeps settings pages under the views, opens General from the gear and leaves from the current page", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ActivityBar />
        <Selected />
      </NextIntlClientProvider>
    )
    const gear = screen.getByRole("button", { name: "Open Settings" })
    const tools = screen.getByRole("button", { name: "Tools" })
    expect(screen.queryByRole("button", { name: "General" })).toBeNull()

    await user.click(tools)
    expect(settingsOpen()).toBe(true)
    expect(useSidebarViewStore.getState().view).toBe("settings")
    expect(screen.getByRole("status").textContent).toBe("tools")
    expect(tools.getAttribute("aria-pressed")).toBe("true")

    await user.click(gear)
    expect(screen.getByRole("status").textContent).toBe("appearance")
    expect(gear.getAttribute("aria-pressed")).toBe("true")
    expect(tools.getAttribute("aria-pressed")).toBe("false")

    await user.click(gear)
    expect(settingsOpen()).toBe(false)
    expect(useSidebarViewStore.getState().view).toBe("projects")

    await user.click(tools)
    await user.click(tools)
    expect(settingsOpen()).toBe(false)

    await user.click(gear)
    await user.click(screen.getByRole("button", { name: "To-dos" }))
    expect(settingsOpen()).toBe(false)
    expect(useSidebarViewStore.getState().view).toBe("tasks")
    // 文件、Git 只在下方面板，活动栏没有入口
    expect(screen.queryByRole("button", { name: "Git" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Files" })).toBeNull()
  })
})

describe("ActivityBar running tasks badge", () => {
  it("counts unarchived in-progress tasks of the active project", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ActivityBar />
      </NextIntlClientProvider>
    )
    const badge = await screen.findByTitle("2 tasks in progress")
    expect(badge.textContent).toBe("2")
  })
})
