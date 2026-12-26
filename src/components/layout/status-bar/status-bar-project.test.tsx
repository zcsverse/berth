import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import enMessages from "@/i18n/messages/en.json"
import {
  useProjectPanelStore,
  useSidebarViewStore,
} from "@/components/layout/sidebar/views"
import type { FolderDetail } from "@/lib/types"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { StatusBarProject } from "./status-bar-project"

const mocks = vi.hoisted(() => ({
  folder: null as FolderDetail | null,
  settingsActive: false,
  watched: null as string | null,
  git: [] as unknown[],
  closeSettings: vi.fn(),
}))

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: mocks.folder }),
}))
vi.mock("@/contexts/settings-workspace-context", () => ({
  useSettingsWorkspace: () => ({
    isActive: mocks.settingsActive,
    closeSettings: mocks.closeSettings,
  }),
}))

vi.mock("@/hooks/use-is-active-chat-mode", () => ({
  useIsActiveChatMode: () => false,
}))
vi.mock("@/hooks/workspace/use-workspace-state-store", () => ({
  useWorkspaceStateStore: (path: string | null) => {
    mocks.watched = path
    return { git: path ? mocks.git : [] }
  },
}))

function folder(id: number, extra: Partial<FolderDetail> = {}): FolderDetail {
  return {
    id,
    name: `p${id}`,
    path: `/p/${id}`,
    project: {
      name: "berth",
      main_folder_id: 1,
      pinned_at: null,
      sort_order: 0,
    },
    git_branch: "main",
    ...extra,
  } as FolderDetail
}

function renderButtonGroup() {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <StatusBarProject />
    </NextIntlClientProvider>
  )
}

function renderButton() {
  renderButtonGroup()
  return screen.getByRole("button")
}

describe("StatusBarProject", () => {
  beforeEach(() => {
    localStorage.clear()
    const root = folder(1, { name: "berth" })
    mocks.folder = folder(2, { name: "berth-wt", git_branch: "dev" })
    mocks.settingsActive = false
    mocks.git = []
    mocks.closeSettings.mockClear()
    useAppWorkspaceStore.setState({
      allFolders: [root, mocks.folder],
      branches: new Map(),
    })
    useAppUiStore.setState({ sidebarOpen: true })
    useSidebarViewStore.setState({ view: "projects" })
    useProjectPanelStore.setState({ collapsed: false, maximized: false })
  })

  it("shows the branch, names the project in the tooltip and does not copy on click", () => {
    const writeText = vi.fn()
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    const button = renderButton()
    expect(button.textContent).toBe("dev")
    expect(button.title).toContain("berth · /p/2")

    fireEvent.click(button)
    expect(writeText).not.toHaveBeenCalled()
  })

  it("toggles the panel in the project view", () => {
    const button = renderButton()
    expect(button.getAttribute("aria-expanded")).toBe("true")

    fireEvent.click(button)
    expect(useProjectPanelStore.getState().collapsed).toBe(true)
    expect(button.getAttribute("aria-expanded")).toBe("false")

    fireEvent.click(button)
    expect(useProjectPanelStore.getState().collapsed).toBe(false)
  })

  it("collapses a maximized panel and leaves maximize", () => {
    useProjectPanelStore.setState({ maximized: true })
    fireEvent.click(renderButton())
    expect(useProjectPanelStore.getState()).toMatchObject({
      collapsed: true,
      maximized: false,
    })
  })

  it("returns to the project view and opens the sidebar before expanding", () => {
    useAppUiStore.setState({ sidebarOpen: false })
    useSidebarViewStore.setState({ view: "tasks" })
    useProjectPanelStore.setState({ collapsed: true })
    fireEvent.click(renderButton())

    expect(useAppUiStore.getState().sidebarOpen).toBe(true)
    expect(useSidebarViewStore.getState().view).toBe("projects")
    expect(useProjectPanelStore.getState().collapsed).toBe(false)
  })

  it("未提交数只在面板开着（已有数据）时显示，点击切到变更；面板收起不监视", () => {
    mocks.git = [{}, {}, {}]
    renderButtonGroup()
    expect(mocks.watched).toBe("/p/2")
    fireEvent.click(screen.getByRole("button", { name: "3 uncommitted files" }))
    expect(useProjectPanelStore.getState().tab).toBe("changes")

    act(() => useProjectPanelStore.setState({ collapsed: true }))
    expect(mocks.watched).toBeNull()
    expect(screen.getAllByRole("button")).toHaveLength(1)
  })

  it("leaves settings mode when opened from settings", () => {
    mocks.settingsActive = true
    useSidebarViewStore.setState({ view: "settings" })
    fireEvent.click(renderButton())

    expect(useSidebarViewStore.getState().view).toBe("projects")
    expect(mocks.closeSettings).toHaveBeenCalledOnce()
  })
})
