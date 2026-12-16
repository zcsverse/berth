import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { useGroupWorkspaceStore } from "@/stores/group-workspace-store"

const mocks = vi.hoisted(() => ({
  listGroups: vi.fn(),
  readGroup: vi.fn(),
  jump: vi.fn(),
  moveWorkspaceTab: vi.fn(),
  panes: [] as unknown[],
  events: [] as unknown[],
  delivery: {} as Record<string, string>,
  members: [] as unknown[],
  showHome: vi.fn(),
  refresh: vi.fn(),
  settings: vi.fn(),
  configs: [] as unknown[],
  agents: [] as unknown[],
  experts: [] as unknown[],
  runtimes: [] as unknown[],
  threads: [] as unknown[],
  createThread: vi.fn(),
  openThreadTab: vi.fn(),
  openExpertTab: vi.fn(),
}))
// 交接另有实现与测试；这里只看专家栏。
vi.mock("../group/acp-handoff", () => ({ handoffAcpMember: vi.fn() }))
vi.mock("@/components/layout/sidebar/agent-launch", () => ({
  // 设置区只看它收到的专家与提交：启动栏本身另有测试。
  AgentLaunchShelfContent: ({
    expert,
    launch,
  }: {
    expert?: string
    launch?: (choice: unknown) => Promise<void>
  }) => (
    <button
      type="button"
      data-launch-expert={expert}
      onClick={() =>
        void launch?.({
          agentLaunchInputs: { expert },
          providerId: 3,
          modelId: "m",
        })
      }
    >
      join
    </button>
  ),
}))
vi.mock("../group/expert-editor", () => ({
  useExperts: () => ({ catalog: { experts: mocks.experts } }),
  useExpertCatalog: (select: (state: unknown) => unknown) =>
    select({ byDevice: { 0: { catalog: { experts: mocks.experts } } } }),
  ExpertCreateForm: () => null,
}))
// 群页另有测试；这里只要群列表。
vi.mock("../group/group-switcher", () => ({
  GroupList: () => <p>group list</p>,
  useChatGroupList: () => [
    { name: "main", title: null, cwd: "/repo/group-dir", members: [] },
  ],
  useChatGroups: { getState: () => ({ reload: vi.fn() }) },
}))
vi.mock("@/lib/workspace/project-home", () => ({
  showProjectHome: () => mocks.showHome(),
}))
// 成员的会话列表另有测试；这里只看成员栏。
vi.mock("../group/member-sessions", () => ({
  MemberSessions: ({ row }: { row: { member: { name: string } } }) => (
    <p>sessions of {row.member.name}</p>
  ),
}))
vi.mock("@/lib/agent/berth-group", async (original) => ({
  ...(await original<object>()),
  listGroups: (...args: unknown[]) => mocks.listGroups(...args),
  listExpertConfigs: () =>
    Promise.resolve({ ok: true, result: { experts: mocks.configs } }),
  setExpertConfig: (...args: unknown[]) => mocks.settings(...args),
  listExpertRuntimes: () =>
    Promise.resolve({ ok: true, result: { experts: mocks.runtimes } }),
  listGlobalThreads: () =>
    Promise.resolve({ ok: true, result: { threads: mocks.threads } }),
  createGlobalThread: (...args: unknown[]) => mocks.createThread(...args),
}))
// 打开工作区 Tab 另有测试；这里只看面板调到了哪条线程 / 哪位专家。
vi.mock("../group/thread-workspace-tabs", async (original) => ({
  ...(await original<object>()),
  openThreadTab: (...args: unknown[]) => mocks.openThreadTab(...args),
  openExpertTab: (...args: unknown[]) => mocks.openExpertTab(...args),
}))
vi.mock("@/components/devices/remote-device-version-notice", () => ({
  RemoteDeviceVersionNotice: () => null,
}))
// 只需要 trimSlash；真模块会连带加载整个 workspace-runtime
vi.mock("@/sessions/project/open-project-session", () => ({
  trimSlash: (path: string) => path.replace(/[\\/]+$/, ""),
  folderIdFor: vi.fn(),
  useOpenProjectSession: () => vi.fn(),
}))
vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => ({}),
}))
vi.mock("@/components/project-management/group/pane-actions", () => ({
  usePaneActions: () => ({ jump: mocks.jump }),
}))
vi.mock("@/lib/terminal/agent-panes", () => ({
  useAllAgentPanes: () => mocks.panes,
  useAgentPaneStore: (select: (state: unknown) => unknown) =>
    select({ seen: {} }),
}))
vi.mock("@/stores/workspace-layout-store", () => ({
  useWorkspaceLayoutStore: {
    getState: () => ({
      moveWorkspaceTab: mocks.moveWorkspaceTab,
      activeTabByPane: { conversation: null },
    }),
  },
}))
vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: (select: (state: unknown) => unknown) =>
    select({
      allFolders: [{ id: 7, path: "/repo/berth-dev", name: "berth-dev" }],
    }),
}))
vi.mock("@/components/project-management/group/use-task-group", () => ({
  useTaskGroup: (...args: unknown[]) => {
    mocks.readGroup(...args)
    return {
      name: "main",
      env: { worktree: "/repo/berth-dev" },
      loaded: true,
      error: null,
      events: mocks.events,
      delivery: mocks.delivery,
      members: mocks.members,
      refresh: mocks.refresh,
    }
  },
}))

vi.mock("@/lib/transport/launchbar", () => ({
  launchbar: () =>
    Promise.resolve({
      type: "file",
      file: {
        agent: "tool",
        diagnostics: [],
        config: { version: 1, items: [] },
      },
    }),
}))
vi.mock("@/hooks/use-agent-profiles", async (original) => ({
  ...(await original<object>()),
  useAgentProfiles: () => ({ agents: mocks.agents }),
}))
import { GroupMembersPanel } from "./group-members-panel"
import { ChatSettings } from "../group/expert-settings"
import { useExpertRuntimeStore } from "../group/group-experts"
import { SidebarHeader } from "@/components/layout/sidebar/sidebar-header"

function renderPanel(folderId: number | null = 7) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SidebarHeader title="Group" />
      <GroupMembersPanel folderId={folderId} />
    </NextIntlClientProvider>
  )
}

function runtime(id: string, name: string, agent?: string, model?: string) {
  return {
    id,
    name,
    config: agent ? { agent, inputs: {}, provider: 3, model } : null,
    source: "global",
    globalConfig: null,
    localOverride: null,
    projectOverride: null,
  }
}

function thread(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    title: null,
    cwd: null,
    members: [],
    expert: null,
    status: "idle",
    updatedAt: 1,
    lastText: null,
    ...extra,
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
  mocks.listGroups.mockResolvedValue({
    ok: true,
    result: { groups: ["main", "other"] },
  })
  mocks.readGroup.mockReset()
  mocks.jump.mockReset().mockReturnValue("terminal:t1")
  mocks.showHome.mockReset()
  mocks.settings.mockReset().mockResolvedValue({ ok: true, result: {} })
  mocks.configs = []
  mocks.agents = [{ id: "tool", name: "Test Agent" }]
  mocks.experts = []
  mocks.panes = [
    {
      descriptor: { terminalId: "t1", targetRef: "pane-ref" },
      state: "working",
      since: 0,
    },
  ]
  mocks.events = []
  mocks.members = [
    {
      name: "agent-1",
      label: "Frontend",
      bodies: [{ target_ref: "pane-ref", agent: "tool" }],
      leftAt: null,
      joined_seq: 1,
    },
  ]
  mocks.delivery = {}
  mocks.runtimes = []
  mocks.threads = []
  mocks.createThread.mockReset()
  mocks.openThreadTab.mockReset()
  mocks.openExpertTab.mockReset()
  useExpertRuntimeStore.setState({ globalEntries: [], globalLoaded: false })
  useGroupWorkspaceStore.setState({
    folderId: 7,
    group: "main",
    previewTabId: null,
    emptyMember: null,
    focusedMember: null,
  })
})

describe("GroupMembersPanel", () => {
  it("defaults to the experts tab and lists each expert with its agent and model", async () => {
    mocks.runtimes = [
      runtime("dev", "Dev", "tool", "m"),
      runtime("writer", "Writer"),
    ]
    renderPanel()
    // 顶栏只有专家 / 群组两个标签，默认停在专家。
    const tabs = screen.getAllByRole("tab")
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Experts", "Groups"])
    expect(await screen.findByText("Test Agent · m")).toBeVisible()
    expect(screen.getByText("Dev")).toBeVisible()
    expect(screen.getByText("Writer")).toBeVisible()
    expect(screen.getByText("No agent chosen")).toBeVisible()
    // 专家不多于 3 位时不放搜索框。
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("opens an expert's latest thread, or starts one when it has none", async () => {
    mocks.runtimes = [
      runtime("dev", "Dev", "tool"),
      runtime("writer", "Writer"),
    ]
    mocks.threads = [
      thread("expert-dev-old", { updatedAt: 1, title: "Old" }),
      thread("expert-dev-new", {
        updatedAt: 9,
        title: "Latest",
        status: "running",
      }),
    ]
    mocks.createThread.mockResolvedValue({
      ok: true,
      result: { name: "expert-writer-abc", title: "Writer" },
    })
    renderPanel()

    // 会话列表异步加载：等运行中会话的停止按钮出现，再点专家。
    await screen.findByRole("button", { name: "Stop" })
    fireEvent.click(screen.getByText("Dev"))
    await vi.waitFor(() =>
      expect(mocks.openThreadTab).toHaveBeenCalledWith(
        "expert-dev-new",
        "Latest",
        "dev"
      )
    )
    expect(mocks.createThread).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText("Writer"))
    await vi.waitFor(() =>
      expect(mocks.openThreadTab).toHaveBeenCalledWith(
        "expert-writer-abc",
        "Writer",
        "writer"
      )
    )
    const [name, title] = mocks.createThread.mock.calls[0] as [string, string]
    expect(name).toMatch(/^expert-writer-/)
    expect(title).toBe("Writer")
  })

  it("searches experts once there are more than three", async () => {
    mocks.runtimes = [
      runtime("dev", "Dev", "tool"),
      runtime("writer", "Writer"),
      runtime("qa", "QA"),
      runtime("ops", "Ops"),
    ]
    renderPanel()
    const input = await screen.findByRole("textbox", { name: "Search Agents…" })
    fireEvent.change(input, { target: { value: "writ" } })
    expect(screen.getByText("Writer")).toBeVisible()
    expect(screen.queryByText("Dev")).toBeNull()
    expect(screen.queryByText("Ops")).toBeNull()
  })

  it("shows the project's groups on the groups tab when a folder is open", async () => {
    renderPanel(7)
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Groups" }))
    fireEvent.click(screen.getByRole("tab", { name: "Groups" }))
    expect(await screen.findByText("group list")).toBeVisible()
  })

  it("lists only global multi-agent groups when no folder is open", async () => {
    mocks.threads = [
      thread("group-1", { title: "Release crew", updatedAt: 5 }),
      thread("expert-dev-abc", { title: "Dev chat", updatedAt: 6 }),
      thread("solo", { title: "Owned", expert: "dev", updatedAt: 7 }),
    ]
    renderPanel(null)
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Groups" }))
    fireEvent.click(screen.getByRole("tab", { name: "Groups" }))
    // 单专家专属线程不算群组。
    fireEvent.click(await screen.findByText("Release crew"))
    expect(screen.queryByText("Dev chat")).toBeNull()
    expect(screen.queryByText("Owned")).toBeNull()
    expect(screen.queryByText("group list")).toBeNull()
    expect(mocks.openThreadTab).toHaveBeenCalledWith(
      "group-1",
      "Release crew",
      null
    )
  })

  it("saves an expert's agent and model from the chat's settings", async () => {
    mocks.agents = [
      { id: "tool", name: "Test Agent", acp: true },
      { id: "other", name: "Other", acp: true },
    ]
    mocks.experts = [{ id: "dev", expert: { name: "Dev" } }]
    mocks.configs = [
      {
        id: "dev",
        name: "Dev",
        config: { agent: "tool", inputs: {}, provider: 1, model: "a" },
      },
    ]
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ChatSettings
          folderId={7}
          expert="dev"
          row={null}
          events={[]}
          onSaved={vi.fn()}
        />
      </NextIntlClientProvider>
    )
    fireEvent.click(document.querySelector("[data-chat-settings]")!)
    // 缺省现在用的 Agent；换了提示开新会话。不在这份对话里没有会话列表。
    const select = document.querySelector<HTMLSelectElement>(
      "[data-expert-settings-agent]"
    )!
    await vi.waitFor(() => expect(select.value).toBe("tool"))
    expect(screen.queryByText("sessions of dev")).toBeNull()
    fireEvent.change(select, { target: { value: "other" } })
    expect(screen.getByText(/starts a new session/)).toBeVisible()
    fireEvent.click(document.querySelector("[data-launch-expert='dev']")!)
    await vi.waitFor(() =>
      expect(mocks.settings).toHaveBeenCalledWith(7, "dev", "other", {
        inputs: { expert: "dev" },
        provider: 3,
        model: "m",
      })
    )
  })

  it("lists a member's sessions in the chat's settings", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ChatSettings
          folderId={7}
          expert={null}
          row={{
            member: mocks.members[0] as never,
            pane: null,
            status: "idle",
            unread: false,
            lastActivity: null,
          }}
          events={[]}
          onSaved={vi.fn()}
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByText("sessions of agent-1")).toBeNull()
    fireEvent.click(document.querySelector("[data-chat-settings]")!)
    expect(screen.getByText("sessions of agent-1")).toBeVisible()
  })
})
