import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"

const mocks = vi.hoisted(() => ({
  agents: [] as unknown[],
  experts: [] as unknown[],
  runtimes: [] as unknown[],
  threads: [] as unknown[],
  openThreadTab: vi.fn(),
  startExpertThread: vi.fn(),
  openExpertTab: vi.fn(),
}))
vi.mock("./expert-catalog", () => ({
  useExperts: () => ({ catalog: { experts: mocks.experts } }),
  useExpertCatalog: (select: (state: unknown) => unknown) =>
    select({ byDevice: { 0: { catalog: { experts: mocks.experts } } } }),
}))
vi.mock("@/lib/agent/berth-group", async (original) => ({
  ...(await original<object>()),
  listExpertRuntimes: () =>
    Promise.resolve({ ok: true, result: { experts: mocks.runtimes } }),
  listGlobalThreads: () =>
    Promise.resolve({ ok: true, result: { threads: mocks.threads } }),
}))
// 打开工作区 Tab 另有测试；这里只看面板调到了哪条线程 / 哪位专家。
vi.mock("./thread-workspace-tabs", async (original) => ({
  ...(await original<object>()),
  openThreadTab: (...args: unknown[]) => mocks.openThreadTab(...args),
  startExpertThread: (...args: unknown[]) => mocks.startExpertThread(...args),
  openExpertTab: (...args: unknown[]) => mocks.openExpertTab(...args),
}))
vi.mock("@/stores/app-workspace-store", () => {
  const state = {
    allFolders: [{ id: 7, path: "/repo/berth-dev", name: "berth-dev" }],
    conversations: [],
  }
  const useAppWorkspaceStore = (select: (s: typeof state) => unknown) =>
    select(state)
  useAppWorkspaceStore.getState = () => state
  useAppWorkspaceStore.subscribe = () => () => {}
  return { useAppWorkspaceStore }
})
vi.mock("@/hooks/use-agent-profiles", async (original) => ({
  ...(await original<object>()),
  useAgentProfiles: () => ({ agents: mocks.agents }),
}))
import { GroupMembersPanel } from "./group-members-panel"
import { useExpertRuntimeStore } from "./expert-runtime-store"
import { SidebarHeader } from "@/components/layout/sidebar/sidebar-header"

function renderPanel() {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SidebarHeader title="Group" />
      <GroupMembersPanel />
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
  mocks.agents = [{ id: "tool", name: "Test Agent" }]
  mocks.experts = []
  mocks.runtimes = []
  mocks.threads = []
  mocks.startExpertThread.mockReset()
  mocks.openThreadTab.mockReset()
  mocks.openExpertTab.mockReset()
  useExpertRuntimeStore.setState({ globalEntries: [], globalLoaded: false })
})

describe("GroupMembersPanel", () => {
  it("puts experts with conversations first and lists the rest by name only", async () => {
    mocks.runtimes = [
      runtime("writer", "Writer"),
      runtime("dev", "Dev", "tool", "m"),
    ]
    mocks.threads = [
      // 刚开、没说过话的不算聊过
      thread("expert-writer-1", { updatedAt: null, title: "Writer" }),
      thread("expert-dev-1", { updatedAt: 5, title: "Fix colours" }),
    ]
    renderPanel()
    const tabs = screen.getAllByRole("tab")
    expect(tabs.map((tab) => tab.ariaLabel)).toEqual(["Experts", "Groups"])
    expect(await screen.findByText("Fix colours")).toBeVisible()
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)
    ).toEqual(["Recent", "Other experts"])
    expect(
      screen
        .getAllByRole("button", { name: /^(Dev|Writer)$/ })
        .map((b) => b.getAttribute("aria-label"))
    ).toEqual(["Dev", "Writer"])
    expect(screen.queryByText("No agent chosen")).toBeNull()
    // 专家不多于 3 位时不放搜索框。
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("opens the latest conversation, the one waiting for approval first, or starts one", async () => {
    mocks.runtimes = [
      runtime("dev", "Dev", "tool"),
      runtime("qa", "QA"),
      runtime("writer", "Writer"),
    ]
    mocks.threads = [
      thread("expert-dev-old", { updatedAt: 1, title: "Old" }),
      thread("expert-dev-new", { updatedAt: 9, title: "Latest" }),
      thread("expert-qa-1", {
        updatedAt: 2,
        title: "Ask",
        status: "permission",
      }),
      thread("expert-qa-2", { updatedAt: 3, title: "Later" }),
    ]
    renderPanel()
    await screen.findByText("Latest")
    fireEvent.click(screen.getByRole("button", { name: "Dev" }))
    expect(mocks.openThreadTab).toHaveBeenLastCalledWith(
      "expert-dev-new",
      "Latest",
      "dev"
    )
    fireEvent.click(screen.getByRole("button", { name: "QA" }))
    expect(mocks.openThreadTab).toHaveBeenLastCalledWith(
      "expert-qa-1",
      "Ask",
      "qa"
    )
    expect(mocks.startExpertThread).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Writer" }))
    expect(mocks.startExpertThread).toHaveBeenCalledWith("writer")
  })

  it("searches experts once there are more than three", async () => {
    mocks.runtimes = [
      runtime("dev", "Dev", "tool"),
      runtime("writer", "Writer"),
      runtime("qa", "QA"),
      runtime("ops", "Ops"),
    ]
    renderPanel()
    const input = await screen.findByRole("textbox", { name: "Search experts" })
    fireEvent.change(input, { target: { value: "writ" } })
    expect(screen.getByText("Writer")).toBeVisible()
    expect(screen.queryByText("Dev")).toBeNull()
    expect(screen.queryByText("Ops")).toBeNull()
  })

  it("lists only multi-agent groups on the groups tab", async () => {
    mocks.threads = [
      // 只有一位成员时后端也会给出 expert，仍是群组
      thread("group-1", {
        title: "Release crew",
        updatedAt: 5,
        members: ["dev"],
        expert: "dev",
      }),
      thread("expert-dev-abc", { title: "Dev chat", updatedAt: 6 }),
      thread("solo", { title: "Owned", expert: "dev", updatedAt: 7 }),
    ]
    renderPanel()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Groups" }))
    fireEvent.click(screen.getByRole("tab", { name: "Groups" }))
    // 单专家专属线程不算群组。
    fireEvent.click(await screen.findByText("Release crew"))
    expect(screen.queryByText("Dev chat")).toBeNull()
    expect(screen.queryByText("Owned")).toBeNull()
    expect(mocks.openThreadTab).toHaveBeenCalledWith("group-1", "Release crew")
  })
})
