import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { useLaunchbar } from "@/components/launchbar/use-launchbar"
import {
  AgentLaunchForm,
  AgentLaunchHeader,
  AgentLaunchMenu,
} from "@/components/layout/sidebar/agent-launch"
import { useStatusBarLaunchStore } from "@/stores/agent-launch-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useToolsSettingsStore } from "@/stores/tools-settings-store"
import { useDeviceSnapshotStore, type NodeOverview } from "@/lib/devices"
import {
  boundedDeviceReplica,
  replicaScopeFromDeviceId,
} from "@/lib/replica/bounded-device-replica"
import { deviceFolderId } from "@/lib/transport/device"

const mocks = vi.hoisted(() => ({
  createTerminal: vi.fn(),
  createFolderTerminal: vi.fn(),
  loadLaunchbar: vi.fn(),
  listModelProviders: vi.fn(),
  listLoginCards: vi.fn(),
  reportAgentLaunchAlert: vi.fn(),
  getPreviewToolStatus: vi.fn(),
  checkToolUpdate: vi.fn(),
  installPreviewTool: vi.fn(),
  sessionItems: [] as Array<{
    externalId: string
    title: string | null
    updatedAt: string
  }>,
}))

vi.mock("@/lib/terminal/create-and-open-primary-terminal", () => ({
  createAndOpenPrimaryTerminalDetailed: (...args: unknown[]) =>
    mocks.createTerminal(...args),
  createAndOpenFolderTerminal: (...args: unknown[]) =>
    mocks.createFolderTerminal(...args),
  tabFromDescriptor: (descriptor: { terminalId: string }) => ({
    id: `terminal:${descriptor.terminalId}`,
  }),
}))

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  subscribe: () => Promise.resolve(() => undefined),
}))

vi.mock("@/lib/terminal/terminal-inventory-query", () => ({
  refreshTerminalInventory: () => Promise.resolve(),
}))

vi.mock("@/lib/terminal/report-agent-launch-alert", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/terminal/report-agent-launch-alert")
    >()
  return {
    ...actual,
    reportAgentLaunchAlert: mocks.reportAgentLaunchAlert,
  }
})

vi.mock("@/lib/transport/launchbar", () => ({
  launchbar: (...args: unknown[]) => mocks.loadLaunchbar(...args),
}))

vi.mock("@/lib/api", () => ({
  listModelProviders: (...args: unknown[]) => mocks.listModelProviders(...args),
  getPreviewToolStatus: (...args: unknown[]) =>
    mocks.getPreviewToolStatus(...args),
  checkToolUpdate: (...args: unknown[]) => mocks.checkToolUpdate(...args),
  installPreviewTool: (...args: unknown[]) => mocks.installPreviewTool(...args),
}))

vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getTransport: () => ({ subscribe: () => Promise.resolve(() => undefined) }),
}))

vi.mock("@/sessions/project/use-project-agent-sessions", () => ({
  useProjectAgentSessions: () => ({
    items: mocks.sessionItems,
    loading: false,
    loadingMore: false,
    error: null,
    sourceWarning: null,
    scanComplete: true,
    hasMore: false,
    loadMore: vi.fn(),
    refresh: vi.fn(),
    resolve: vi.fn(),
  }),
}))

vi.mock("@/lib/model-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/model-provider")>()
  return {
    ...actual,
    listLoginCards: mocks.listLoginCards,
  }
})

const demoProfile = {
  id: "claude",
  name: "Claude Code",
  icon: null,
  description: null,
  projectType: "claude",
}

function installed(version: string | null) {
  return {
    installed: true,
    version,
    path: "/bin/claude",
    runtimeError: null,
    installScript: false,
    canUpdate: true,
  }
}

function renderShelf(
  props?: Partial<React.ComponentProps<typeof AgentLaunchForm>>
) {
  const defaultProps: React.ComponentProps<typeof AgentLaunchForm> = {
    agentId: "claude",
    workingDirectory: "/test/project",
    folderId: 42,
    onClose: vi.fn(),
    ...props,
  }
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AgentLaunchForm {...defaultProps} />
    </NextIntlClientProvider>
  )
}

describe("AgentLaunchForm", () => {
  beforeEach(() => {
    localStorage.clear()
    mocks.createTerminal.mockReset().mockResolvedValue({ terminalId: "term-1" })
    mocks.loadLaunchbar
      .mockReset()
      .mockImplementation((request: { type: string }) =>
        Promise.resolve(
          request.type === "list_agents"
            ? { type: "agents", agents: [demoProfile], directory: "/tools" }
            : {
                type: "file",
                file: {
                  agent: "claude",
                  config: {
                    version: 1,
                    items: [
                      {
                        id: "verbose",
                        component: "switch",
                        label: "Verbose",
                        defaultValue: "false",
                      },
                    ],
                  },
                  diagnostics: [],
                },
              }
        )
      )
    mocks.listModelProviders.mockReset().mockResolvedValue([])
    mocks.listLoginCards.mockReset().mockResolvedValue([])
    mocks.reportAgentLaunchAlert.mockReset()
    mocks.sessionItems.length = 0
    useToolsSettingsStore.setState({
      programs: {},
      updateChecks: {},
      installs: {},
    })
    mocks.getPreviewToolStatus.mockReset().mockResolvedValue(null)
    mocks.checkToolUpdate.mockReset().mockResolvedValue(null)
    mocks.installPreviewTool.mockReset()
  })

  it("loads the catalog without keys and keeps login cards when providers fail", async () => {
    mocks.loadLaunchbar.mockImplementation((request: { type: string }) =>
      Promise.resolve(
        request.type === "list_agents"
          ? { type: "agents", agents: [demoProfile], directory: "/tools" }
          : {
              type: "file",
              file: {
                agent: "claude",
                config: {
                  version: 1,
                  items: [
                    {
                      id: "provider",
                      component: "select",
                      label: "Provider",
                      optionsFrom: "providerVendor",
                      protocols: ["claude"],
                    },
                  ],
                },
                diagnostics: [],
              },
            }
      )
    )
    mocks.listModelProviders.mockRejectedValue(
      new Error("database unavailable")
    )
    mocks.listLoginCards.mockResolvedValue([
      {
        agentId: "claude",
        agentName: "Claude Code",
        loginId: "official",
        label: "Official login",
        hasUsage: false,
        hasModels: false,
      },
    ])
    const { result } = renderHook(
      () =>
        useLaunchbar({
          agentId: "claude",
          workingDirectory: "/test/project",
          folderId: 42,
        }),
      {
        wrapper: ({ children }) => (
          <NextIntlClientProvider locale="en" messages={en}>
            {children}
          </NextIntlClientProvider>
        ),
      }
    )
    await waitFor(() => expect(result.current.binding.loginId).toBe("official"))
    expect(mocks.listModelProviders).toHaveBeenCalledWith(false, 0)
    expect(result.current.providers).toEqual([])
    expect(mocks.reportAgentLaunchAlert).toHaveBeenCalledWith(
      "Failed to load providers.",
      "database unavailable"
    )
  })

  it("stays quiet when the agent's program is installed and current", async () => {
    mocks.getPreviewToolStatus.mockResolvedValue(installed("2.1.288"))
    mocks.checkToolUpdate.mockResolvedValue({
      latest: "2.1.288",
      updateAvailable: false,
    })
    renderShelf()

    await screen.findByRole("button", { name: /^Start / })
    await waitFor(() => expect(mocks.checkToolUpdate).toHaveBeenCalled())
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("warns about a missing program above the form", async () => {
    mocks.getPreviewToolStatus.mockResolvedValue({
      ...installed(null),
      installed: false,
      path: null,
    })
    renderShelf()

    expect(await screen.findByText(/program was not found/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Details" })).toBeInTheDocument()
  })

  it("offers an update and runs it through the plugin", async () => {
    const user = userEvent.setup()
    mocks.getPreviewToolStatus.mockResolvedValue(installed("2.1.284"))
    mocks.checkToolUpdate.mockResolvedValue({
      latest: "2.1.288",
      updateAvailable: true,
    })
    mocks.installPreviewTool.mockResolvedValue(installed("2.1.288"))
    renderShelf()

    expect(await screen.findByText("2.1.288 available")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Update" }))
    expect(mocks.installPreviewTool).toHaveBeenCalledWith(
      expect.any(String),
      "claude",
      true
    )
  })

  it("leaves the agent identity to the sidebar header", async () => {
    renderShelf()

    await screen.findByRole("button", { name: /^Start / })
    expect(screen.queryByText("Claude Code")).toBeNull()
    expect(screen.queryByText("test-project")).toBeNull()
  })

  it("shows a compact usage summary in the header without refresh or plan", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <AgentLaunchHeader
          agentId="claude"
          device={0}
          name="Claude Code"
          onBack={vi.fn()}
          usageState={{
            subject: "claude",
            status: "ready",
            planType: "Pro",
            windows: [
              {
                id: "session",
                label: "5h",
                usedPercent: 42,
                resetsAt: Date.now() + 3_600_000,
              },
              {
                id: "weekly",
                label: "7d",
                usedPercent: 71,
                remaining: 15,
                unit: "tokens",
              },
            ],
            diagnostics: [],
          }}
        />
      </NextIntlClientProvider>
    )

    expect(screen.getByText("Claude Code")).toBeDefined()
    expect(screen.queryByText("Pro")).toBeNull()
    expect(screen.getByText("5h")).toBeDefined()
    expect(screen.getByText("42%")).toBeDefined()
    expect(screen.getByText("7d")).toBeDefined()
    expect(screen.getByText("71%")).toBeDefined()
    expect(screen.queryByTitle("Refresh")).toBeNull()
  })

  it("goes back to the agent list from the header", async () => {
    const onBack = vi.fn()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <AgentLaunchHeader
          agentId="claude"
          device={0}
          name="Claude"
          onBack={onBack}
        />
      </NextIntlClientProvider>
    )
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Choose another agent" }))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it("does not render usage error diagnostics in the launch shelf", async () => {
    renderShelf()

    await screen.findByRole("button", { name: /^Start / })
    expect(screen.queryByText("Usage request failed")).toBeNull()
    expect(screen.queryByText("Token expired")).toBeNull()
  })

  it("launches the CLI with inputs and closes the shelf", async () => {
    const onClose = vi.fn()
    const user = userEvent.setup()
    renderShelf({ onClose })

    const launchButton = await screen.findByRole("button", { name: /^Start / })
    await user.click(launchButton)

    await waitFor(() => {
      expect(mocks.createTerminal).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/test/project",
          folderId: 42,
          agentContractId: "claude",
        })
      )
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it("does not render the terminal button inside the launch shelf", async () => {
    renderShelf()

    expect(screen.queryByRole("button", { name: "New Terminal" })).toBeNull()
  })

  it("launches the CLI when pressing Enter key", async () => {
    const onClose = vi.fn()
    const user = userEvent.setup()
    renderShelf({ onClose })

    await screen.findByRole("button", { name: /^Start / })
    await user.keyboard("{Enter}")

    await waitFor(() => {
      expect(mocks.createTerminal).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/test/project",
          folderId: 42,
          agentContractId: "claude",
        })
      )
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it.each([
    ["gone", {}],
    ["reviewer", { expert: "reviewer" }],
  ])(
    "drops a remembered expert that no longer exists (%s)",
    async (saved, inputs) => {
      localStorage.setItem(
        "berth:launchbar-values:claude",
        JSON.stringify({ expert: saved })
      )
      mocks.loadLaunchbar.mockImplementation((request: { type: string }) =>
        Promise.resolve(
          request.type === "list_agents"
            ? { type: "agents", agents: [demoProfile], directory: "/tools" }
            : {
                type: "file",
                file: {
                  agent: "claude",
                  config: {
                    version: 1,
                    items: [
                      {
                        id: "expert",
                        component: "select",
                        label: "Expert",
                        optionsFrom: "experts",
                        options: [{ value: "reviewer", label: "Reviewer" }],
                      },
                    ],
                  },
                  diagnostics: [],
                },
              }
        )
      )
      const user = userEvent.setup()
      renderShelf()

      await user.click(await screen.findByRole("button", { name: /^Start / }))

      await waitFor(() =>
        expect(mocks.createTerminal).toHaveBeenCalledWith(
          expect.objectContaining({ agentLaunchInputs: inputs })
        )
      )
    }
  )

  it("renders launchbar diagnostics with role='alert'", async () => {
    mocks.loadLaunchbar.mockImplementation((request: { type: string }) =>
      Promise.resolve(
        request.type === "list_agents"
          ? { type: "agents", agents: [demoProfile], directory: "/tools" }
          : {
              type: "file",
              file: {
                agent: "claude",
                config: null,
                diagnostics: [
                  {
                    severity: "error",
                    message: "Missing required API credentials",
                  },
                ],
              },
            }
      )
    )

    renderShelf()

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain("Missing required API credentials")
  })
})

describe("AgentLaunchMenu", () => {
  beforeEach(() => {
    mocks.loadLaunchbar.mockImplementation((request: { type: string }) =>
      Promise.resolve(
        request.type === "list_agents"
          ? { type: "agents", agents: [demoProfile], directory: "/tools" }
          : {
              type: "file",
              file: { agent: "claude", config: null, diagnostics: [] },
            }
      )
    )
    useStatusBarLaunchStore.getState().closeLaunchShelf()
  })

  const renderMenu = () =>
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <AgentLaunchMenu />
      </NextIntlClientProvider>
    )

  it("picks an agent from the + menu, then shows its launch form", async () => {
    const user = userEvent.setup()
    renderMenu()

    await user.click(screen.getByRole("button", { name: "Launch agent" }))
    await user.click(
      await screen.findByRole("menuitem", { name: "Claude Code" })
    )

    expect(useStatusBarLaunchStore.getState().activeLaunchAgentId).toBe(
      "claude"
    )
    await screen.findByRole("button", { name: /^Start / })
    await user.click(
      screen.getByRole("button", { name: "Choose another agent" })
    )
    expect(
      await screen.findByRole("menuitem", { name: "Claude Code" })
    ).toBeDefined()
  })

  it("opens straight to the form when an entry point names the agent", async () => {
    renderMenu()
    act(() => {
      useStatusBarLaunchStore
        .getState()
        .openLaunchShelf("claude", { expert: "reviewer" })
    })

    await screen.findByRole("button", { name: /^Start / })
    expect(screen.queryByRole("menuitem")).toBeNull()
  })

  it("continues the clicked session: preselected, and passed to launch.js", async () => {
    mocks.createTerminal.mockResolvedValue({ terminalId: "term-1" })
    mocks.loadLaunchbar.mockImplementation((request: { type: string }) =>
      Promise.resolve(
        request.type === "list_agents"
          ? { type: "agents", agents: [demoProfile], directory: "/tools" }
          : {
              type: "file",
              file: {
                agent: "claude",
                config: {
                  version: 1,
                  items: [
                    {
                      id: "session",
                      component: "select",
                      label: "Session",
                      optionsFrom: "projectSessions",
                    },
                  ],
                },
                diagnostics: [],
              },
            }
      )
    )
    const user = userEvent.setup()
    renderMenu()
    act(() => {
      useStatusBarLaunchStore.getState().openLaunchShelf("claude", {
        folderId: 7,
        workingDirectory: "/work/app",
        session: { id: "sess-1", title: "Fix login" },
      })
    })

    // 不在最近一页列表里也显示得出标题
    expect(
      await screen.findByRole("combobox", { name: "Session" })
    ).toHaveTextContent("Fix login")
    await user.click(screen.getByRole("button", { name: /^Start / }))
    await waitFor(() =>
      expect(mocks.createTerminal).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/work/app",
          folderId: 7,
          agentLaunchInputs: expect.objectContaining({ session: "sess-1" }),
        })
      )
    )
  })

  it("drops the preselected session when another agent is chosen", () => {
    const store = useStatusBarLaunchStore.getState()
    act(() => {
      store.openLaunchShelf("claude", {
        folderId: 7,
        session: { id: "sess-1", title: null },
      })
      store.setActiveLaunchAgentId("codex")
    })
    const { launchPreset } = useStatusBarLaunchStore.getState()
    expect(launchPreset?.folderId).toBe(7)
    expect(launchPreset?.session).toBeUndefined()
  })

  it("separates the terminal item only when there are agents above it", async () => {
    const user = userEvent.setup()
    const { unmount } = renderMenu()
    await user.click(screen.getByRole("button", { name: "Launch agent" }))
    await screen.findByRole("menuitem", { name: "Claude Code" })
    expect(screen.getByRole("separator")).toBeDefined()
    unmount()

    mocks.loadLaunchbar.mockResolvedValue({
      type: "agents",
      agents: [],
      directory: "/tools",
    })
    useStatusBarLaunchStore.getState().closeLaunchShelf()
    renderMenu()
    await user.click(screen.getByRole("button", { name: "Launch agent" }))
    await screen.findByRole("menuitem", { name: "New Terminal" })
    await waitFor(() => expect(screen.queryByRole("separator")).toBeNull())
  })

  it("opens a plain terminal in the active project from the + menu", async () => {
    useAppWorkspaceStore.setState({
      activeFolderId: 7,
      allFolders: [{ id: 7, path: "/work/app" }],
    } as never)
    const user = userEvent.setup()
    renderMenu()

    await user.click(screen.getByRole("button", { name: "Launch agent" }))
    await user.click(
      await screen.findByRole("menuitem", { name: "New Terminal" })
    )

    expect(mocks.createFolderTerminal).toHaveBeenCalledWith(
      { cwd: "/work/app", folderId: 7 },
      expect.any(Function)
    )
    expect(useStatusBarLaunchStore.getState().launchOpen).toBe(false)
  })
})

describe("AgentLaunchForm remoteEnv", () => {
  beforeEach(() => {
    useDeviceSnapshotStore.setState({ devices: [] })
    boundedDeviceReplica.clearAll()
    mocks.createTerminal.mockReset()
    mocks.reportAgentLaunchAlert.mockReset()
    mocks.loadLaunchbar.mockImplementation((request: { type: string }) =>
      Promise.resolve(
        request.type === "list_agents"
          ? { type: "agents", agents: [demoProfile], directory: "/tools" }
          : {
              type: "file",
              file: {
                agent: "claude",
                config: { version: 1, items: [] },
                diagnostics: [],
              },
            }
      )
    )
  })

  it("hides environment selector when no remote node projects are available", async () => {
    renderShelf()
    await screen.findByRole("button", { name: /^Start / })
    expect(screen.queryByRole("combobox", { name: "Environment" })).toBeNull()
  })

  it("hides environment selector when launching inside a remote device folder", async () => {
    useDeviceSnapshotStore.setState({
      devices: [
        {
          id: 3,
          name: "linux-box",
          target: "dev@linux-box",
          localDir: "/tmp/linux-box",
          node: { berth: "/usr/local/bin/berth", status: { state: "online" } },
          shown: ["/srv/app"],
        },
      ],
    })
    renderShelf({
      folderId: deviceFolderId(3, 1),
      workingDirectory: "berth-device://3/srv/app",
    })
    await screen.findByRole("button", { name: /^Start / })
    expect(screen.queryByRole("combobox", { name: "Environment" })).toBeNull()
  })

  it("passes selected remoteEnv to terminal creation and defaults to Local", async () => {
    const user = userEvent.setup()
    const overview: NodeOverview = {
      host: "linux-box",
      os: "linux",
      projects: [
        {
          id: 11,
          name: "api-server",
          path: "/srv/api-server",
          git_branch: null,
          parent_id: null,
          is_open: true,
          opened_at: "2026-01-01T00:00:00Z",
          sort_order: 0,
        },
      ],
    }
    boundedDeviceReplica.upsert(
      replicaScopeFromDeviceId(3),
      "folders",
      "overview",
      overview
    )
    useDeviceSnapshotStore.setState({
      devices: [
        {
          id: 3,
          name: "linux-box",
          target: "dev@linux-box",
          localDir: "/tmp/linux-box",
          node: { berth: "/usr/local/bin/berth", status: { state: "online" } },
          shown: ["/srv/api-server"],
        },
      ],
    })
    mocks.createTerminal.mockResolvedValue({ terminalId: "term-remote-1" })

    renderShelf()
    const envCombobox = await screen.findByRole("combobox", {
      name: "Environment",
    })
    expect(envCombobox.textContent).toContain("Local")

    await user.click(envCombobox)
    const remoteOption = await screen.findByRole("option", {
      name: /linux-box.*api-server/,
    })
    await user.click(remoteOption)
    expect(envCombobox.textContent).toContain("linux-box · api-server")

    await user.click(screen.getByRole("button", { name: /^Start / }))

    await waitFor(() => {
      expect(mocks.createTerminal).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/test/project",
          folderId: 42,
          agentContractId: "claude",
          remoteEnv: {
            deviceId: 3,
            remoteCwd: "/srv/api-server",
          },
        })
      )
    })
  })

  it("maps remoteEnv.winfspMissing error to localized alert detail", async () => {
    const user = userEvent.setup()
    useDeviceSnapshotStore.setState({
      devices: [
        {
          id: 3,
          name: "linux-box",
          target: "dev@linux-box",
          localDir: "/tmp/linux-box",
          node: { berth: "/usr/local/bin/berth", status: { state: "online" } },
          shown: ["/srv/app"],
        },
      ],
    })
    mocks.createTerminal.mockRejectedValue(new Error("remoteEnv.winfspMissing"))

    renderShelf()
    const envCombobox = await screen.findByRole("combobox", {
      name: "Environment",
    })
    await user.click(envCombobox)
    await user.click(
      await screen.findByRole("option", { name: /linux-box.*app/ })
    )
    await user.click(screen.getByRole("button", { name: /^Start / }))

    await waitFor(() => {
      expect(mocks.reportAgentLaunchAlert).toHaveBeenCalledWith(
        "Failed to launch Claude Code",
        en.Folder.terminal.remoteEnvWinfspMissing
      )
    })
  })
})

describe("AgentLaunchMenu", () => {
  it("lists only agents whose program is on that device", async () => {
    mocks.loadLaunchbar.mockReset().mockResolvedValue({
      type: "agents",
      directory: "/tools",
      agents: [
        { ...demoProfile, id: "ready", name: "Ready", programInstalled: true },
        {
          ...demoProfile,
          id: "absent",
          name: "Absent",
          programInstalled: false,
        },
        // 没有安装声明，或那台设备是旧版：检测不出就照常列。
        { ...demoProfile, id: "unknown", name: "Unknown" },
      ],
    })
    useStatusBarLaunchStore.setState({
      launchOpen: true,
      activeLaunchAgentId: null,
    })
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <AgentLaunchMenu />
      </NextIntlClientProvider>
    )
    expect(
      await screen.findByRole("menuitem", { name: "Ready" })
    ).toBeInTheDocument()
    expect(screen.getByRole("menuitem", { name: "Unknown" })).toBeVisible()
    expect(screen.queryByRole("menuitem", { name: "Absent" })).toBeNull()
  })
})
