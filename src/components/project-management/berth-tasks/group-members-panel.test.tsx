import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"

const mocks = vi.hoisted(() => ({
  agents: [] as unknown[],
  experts: [] as unknown[],
  runtimes: [] as unknown[],
  threads: [] as unknown[],
  createThread: vi.fn(),
  openThreadTab: vi.fn(),
  openExpertTab: vi.fn(),
}))
vi.mock("../group/expert-editor", () => ({
  useExperts: () => ({ catalog: { experts: mocks.experts } }),
  useExpertCatalog: (select: (state: unknown) => unknown) =>
    select({ byDevice: { 0: { catalog: { experts: mocks.experts } } } }),
  ExpertCreateForm: () => null,
}))
vi.mock("@/lib/agent/berth-group", async (original) => ({
  ...(await original<object>()),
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
import { useExpertRuntimeStore } from "../group/group-experts"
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
  mocks.createThread.mockReset()
  mocks.openThreadTab.mockReset()
  mocks.openExpertTab.mockReset()
  useExpertRuntimeStore.setState({ globalEntries: [], globalLoaded: false })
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

  it("lists only multi-agent groups on the groups tab", async () => {
    mocks.threads = [
      thread("group-1", { title: "Release crew", updatedAt: 5 }),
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
    expect(mocks.openThreadTab).toHaveBeenCalledWith(
      "group-1",
      "Release crew",
      null
    )
  })
})
