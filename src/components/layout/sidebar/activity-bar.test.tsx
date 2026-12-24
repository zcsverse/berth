import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { ActivityBar } from "@/components/layout/sidebar/activity-bar"
import { useSidebarViewStore } from "@/components/layout/sidebar/views"
import { useWorkbenchLayout } from "@/hooks/workspace/use-workbench-layout"
import type { WorkspaceTabRef } from "@/lib/workspace/workspace-tab-placement"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { id: 7, path: "/p" } }),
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

/** 设置在中间栏、终端在右侧面板，两边同时看得见；焦点放到其中一边。 */
const focusTab = (tab: WorkspaceTabRef) =>
  act(() =>
    useWorkspaceLayoutStore.setState({
      activeWorkspaceTab: tab,
      activePane: tab.kind === "global" ? "files" : "conversation",
    })
  )
const TERMINAL: WorkspaceTabRef = { kind: "primary", id: "t", type: "terminal" }
const SETTINGS: WorkspaceTabRef = { kind: "global", id: "settings" }

describe("设置与终端并排时的侧栏", () => {
  it("切走的视图不被抢回；焦点回到设置或再点齿轮，侧栏切回设置；关掉设置回到之前的视图", async () => {
    const user = userEvent.setup()
    useWorkspaceLayoutStore.getState().reset()
    useSidebarViewStore.setState({ view: "projects" })
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ActivityBar />
      </NextIntlClientProvider>
    )
    const view = () => useSidebarViewStore.getState().view
    const gear = screen.getByRole("button", { name: "Open Settings" })
    await user.click(gear)
    focusTab(TERMINAL)
    await user.click(screen.getByRole("button", { name: "To-dos" }))
    expect(view()).toBe("tasks")

    focusTab(SETTINGS)
    expect(view()).toBe("settings")

    // 焦点一直在设置上，视图被命令等换走：再点齿轮也要回来，收起的侧栏一并展开
    act(() => {
      useSidebarViewStore.getState().setView("memory")
      useAppUiStore.setState({ sidebarOpen: false })
    })
    await user.click(gear)
    expect(view()).toBe("settings")
    expect(useAppUiStore.getState().sidebarOpen).toBe(true)

    act(() => useWorkspaceLayoutStore.getState().closeGlobalTab("settings"))
    expect(view()).toBe("memory")
  })
})
