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
  it("merges settings into a single gear button and leaves settings view without closing the tab", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ActivityBar />
        <Selected />
      </NextIntlClientProvider>
    )
    const gear = screen.getByRole("button", { name: "Open Settings" })
    // 活动栏不再放独立的 Tools / General 图标，统一由单个齿轮进入设置。
    expect(screen.queryByRole("button", { name: "Tools" })).toBeNull()
    expect(screen.queryByRole("button", { name: "General" })).toBeNull()

    await user.click(gear)
    expect(settingsOpen()).toBe(true)
    expect(useSidebarViewStore.getState().view).toBe("settings")
    expect(screen.getByRole("status").textContent).toBe("model-providers")
    expect(gear.getAttribute("aria-pressed")).toBe("true")

    // 切换到侧栏视图时仅离开设置视图，设置 tab 保留待点 × 关闭。
    await user.click(screen.getByRole("button", { name: "To-dos" }))
    expect(settingsOpen()).toBe(true)
    expect(useSidebarViewStore.getState().view).toBe("tasks")
    // 文件、Git、设备监控不在活动栏单独占位（设备监控已合并到项目列表视图）
    expect(screen.queryByRole("button", { name: "Git" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Files" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Devices" })).toBeNull()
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
