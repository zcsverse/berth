import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { ActivityBar } from "@/components/layout/sidebar/activity-bar"
import { useSidebarViewStore } from "@/components/layout/sidebar/views"
import { useWorkbenchLayout } from "@/hooks/workspace/use-workbench-layout"
import type { WorkspaceTabRef } from "@/lib/workspace/workspace-tab-placement"
import { usePluginViewsStore } from "@/lib/plugins/plugin-views"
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
    // 收起侧栏靠再点一次当前视图，不另放按钮
    expect(screen.queryByRole("button", { name: "Hide Sidebar" })).toBeNull()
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

describe("活动栏的视图与告警", () => {
  const renderBar = () =>
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ActivityBar />
      </NextIntlClientProvider>
    )

  it("有插件视图时才在内置视图后加分隔", () => {
    usePluginViewsStore.setState({ views: [], load: async () => {} })
    const { rerender } = renderBar()
    expect(screen.queryByRole("separator")).toBeNull()
    act(() =>
      usePluginViewsStore.setState({
        views: [
          {
            plugin: "demo",
            id: "main",
            title: "Demo",
            location: "sidebar",
            permissions: [],
          },
        ],
      })
    )
    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <ActivityBar />
      </NextIntlClientProvider>
    )
    const separator = screen.getByRole("separator")
    expect(separator.previousElementSibling?.ariaLabel).toBe("Memory")
    expect(separator.nextElementSibling?.ariaLabel).toBe("Demo")
    act(() => usePluginViewsStore.setState({ views: [] }))
  })

  it("告警在设置上方，有告警才显示数字，错误与警告标红；待处理的不能清除或关掉", async () => {
    const user = userEvent.setup()
    useAppUiStore.getState().resetAppUi()
    const { container } = renderBar()
    const bell = screen.getByRole("button", { name: "Alerts" })
    const gear = screen.getByRole("button", { name: "Open Settings" })
    expect(
      bell.compareDocumentPosition(gear) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    const badge = () =>
      container.querySelector<HTMLElement>("[data-alert-badge]")
    expect(badge()).toBeNull()

    act(() => void useAppUiStore.getState().pushAlert("info", "copied"))
    expect(badge()?.dataset.alertBadge).toBe("info")
    act(() =>
      useAppUiStore
        .getState()
        .syncPendingAlerts("ask:", [
          { id: "ask:1", level: "warning", message: "waiting" },
        ])
    )
    expect(badge()?.dataset.alertBadge).toBe("problem")
    expect(badge()?.textContent).toBe("2")

    await user.click(screen.getByRole("button", { name: "Alerts 2" }))
    // 两条提醒，只有普通的那条能关
    expect(screen.getAllByRole("button", { name: "Dismiss" })).toHaveLength(1)
    await user.click(screen.getByRole("button", { name: "Clear all" }))
    expect(screen.queryByText("copied")).toBeNull()
    expect(screen.getByText("waiting")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Clear all" })).toBeNull()
    act(() => useAppUiStore.getState().resetAppUi())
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
