import { act, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { useStatusBarLaunchStore } from "@/stores/agent-launch-store"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useDeviceSnapshotStore, type LocalDevice } from "@/lib/devices"
import { ActivityBar } from "@/components/layout/sidebar/activity-bar"
import { StatusBar } from "@/components/layout/status-bar/status-bar"

const mocks = vi.hoisted(() => ({ mobile: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.mobile }))

vi.mock("@/hooks/workspace/use-workspace-state-store", () => ({
  useWorkspaceStateStore: () => ({ git: [] }),
}))

const demoProfiles = [
  {
    id: "claude",
    name: "Claude Code",
    icon: null,
    description: null,
    projectType: "claude",
  },
  {
    id: "codex",
    name: "OpenAI Codex",
    icon: null,
    description: null,
    projectType: "codex",
  },
]

vi.mock("@/contexts/settings-workspace-context", () => ({
  useSettingsWorkspace: () => ({ openSettings: vi.fn() }),
}))
vi.mock("@/hooks/workspace/use-open-folder-picker", () => ({
  useOpenFolderPicker: () => ({
    openFolderPicker: vi.fn(),
    browserDialog: null,
  }),
}))

vi.mock("@/hooks/use-agent-profiles", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/hooks/use-agent-profiles")>()
  return {
    ...actual,
    useAgentProfilesStore: (
      selector: (state: {
        byDevice: Record<number, { agents: typeof demoProfiles }>
      }) => unknown
    ) => selector({ byDevice: { 0: { agents: demoProfiles } } }),
    useAgentProfile: (_device: number, key: string) =>
      actual.findAgentProfile(demoProfiles, key),
    useAgentProfiles: () => ({
      agents: demoProfiles,
      refresh: vi.fn(),
    }),
  }
})

vi.mock("@/lib/transport/usage", () => ({
  readSharedAccountUsage: vi.fn().mockResolvedValue([]),
  readAccountUsage: vi.fn().mockResolvedValue([
    {
      subject: "claude",
      status: "ready",
      planType: "Pro",
      windows: [{ id: "5h", label: "5h", usedPercent: 45 }],
      diagnostics: [],
    },
  ]),
  subscribeProviderUsageUpdated: vi.fn().mockResolvedValue(() => {}),
  subscribeProviderUsageChanged: vi.fn().mockResolvedValue(() => {}),
}))

vi.mock("@/lib/transport/launchbar", () => ({
  launchbar: vi.fn().mockResolvedValue({
    type: "file",
    file: { agent: "claude", config: null, diagnostics: [] },
  }),
}))

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({
    activeFolderId: 1,
    activeFolder: { id: 1, name: "my-app", path: "/workspace/my-app" },
  }),
}))

function renderStatusBar() {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ActivityBar />
      <StatusBar />
    </NextIntlClientProvider>
  )
}

describe("StatusBar integration with LaunchShelf", () => {
  beforeEach(() => {
    localStorage.clear()
    mocks.mobile = false
    useAppUiStore.getState().resetAppUi()
    useStatusBarLaunchStore.setState({ activeLaunchAgentId: null })
  })

  it("hides while the soft keyboard is open but keeps usage mounted", async () => {
    const { container } = renderStatusBar()
    await screen.findByRole("img", { name: /45%/ })
    const root = container.querySelector("[data-slot='status-bar']")
      ?.parentElement as HTMLElement
    expect(root.classList.contains("hidden")).toBe(false)
    act(() => useAppUiStore.setState({ softKeyboardOpen: true }))
    expect(root.classList.contains("hidden")).toBe(true)
    // 用量段只是藏起来，仍挂载着（启动栏靠它同步用量）。
    expect(screen.getByLabelText(/45%/)).toBeDefined()
  })

  it("shows usage in the status bar and no agent launchers in the chrome", async () => {
    // 启动 Agent 只在辅助面板 tab 条的「+」里；活动栏与状态栏都不放启动器。
    const { container } = renderStatusBar()
    expect(await screen.findByRole("img", { name: /45%/ })).toBeDefined()
    expect(container.querySelector("[data-agent-id]")).toBeNull()
  })

  it("does not render terminal launcher button in status bar (moved to right edge chrome)", () => {
    renderStatusBar()

    expect(screen.queryByRole("button", { name: "New Terminal" })).toBeNull()
  })

  it("桌面上告警在活动栏，手机上留在状态栏", () => {
    const { container, unmount } = renderStatusBar()
    const inBar = (root: HTMLElement) =>
      root
        .querySelector("[data-slot='status-bar']")
        ?.contains(
          screen.getAllByRole("button", { name: "Alerts" }).slice(-1)[0]!
        )
    expect(inBar(container)).toBe(false)
    unmount()

    mocks.mobile = true
    const mobile = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <StatusBar />
      </NextIntlClientProvider>
    )
    expect(inBar(mobile.container)).toBe(true)
  })

  it("显示当前项目所在的设备", () => {
    useDeviceSnapshotStore.setState({
      local: { host: "workstation", os: "linux", arch: "x64" } as LocalDevice,
    })
    renderStatusBar()
    expect(
      screen.getByRole("button", { name: "Device page: workstation" })
    ).toBeDefined()
  })

  it("renders read-only usage in one full-width bar", async () => {
    const { container } = renderStatusBar()
    const bar = container.querySelector("[data-slot='status-bar']")
    expect(bar).toBeTruthy()
    // Usage is read-only text here; the launcher button is not part of the bar.
    expect(await screen.findByRole("img", { name: /45%/ })).toBeDefined()
    expect(bar?.querySelector("button[data-agent-id]")).toBeNull()
  })
})
