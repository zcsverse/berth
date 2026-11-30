import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type { TaskWorkspaceTab } from "@/lib/files/file-workspace-tab"

const getTaskView = vi.fn()
const readTaskGroup = vi.fn()
const startTask = vi.fn()
const postToMember = vi.fn()
const ensureGroupWatch = vi.fn()
const finishTask = vi.fn()
const changeTaskState = vi.fn()
const saveTask = vi.fn()
const listGroups = vi.fn()
const assignTask = vi.fn()
const terminateTerminalSession = vi.fn()
const requestAgentLaunch = vi.fn()
const setActiveFolderId = vi.fn()
const refreshProjectMembers = vi.fn()
const jump = vi.fn()
const openTaskTab = vi.fn()
const closeFileTab = vi.fn()
const activateFolderWorkspace = vi.fn()
const selectWorkspaceTab = vi.fn()
const readFileForEdit = vi.fn()
const openFilePreview = vi.fn()
const openCommitDiff = vi.fn()
const openSession = vi.fn()
const sendToAgent = vi.fn()
const createTask = vi.fn()

const folders = [
  { id: 7, path: "/repo", project: { main_folder_id: 7, dir: "/spaces/1" } },
  { id: 8, path: "/repo-demo" },
]

vi.mock("./task-schedule", () => ({ TaskSchedule: () => null }))
vi.mock("@/hooks/use-send-to-agent", () => ({
  useSendToAgent: () => ({ send: sendToAgent }),
}))
vi.mock("@/sessions/project/open-project-session", () => ({
  useOpenProjectSession: () => openSession,
}))
vi.mock("@/lib/agent/berth-tasks", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getTaskView: (...args: unknown[]) => getTaskView(...args),
  changeTaskState: (...args: unknown[]) => changeTaskState(...args),
  saveTask: (...args: unknown[]) => saveTask(...args),
  createTask: (...args: unknown[]) => createTask(...args),
}))
// 正文编辑器（CodeMirror）在 jsdom 里换成只显示正文的桩。
vi.mock("./task-body-editor", () => ({
  TaskBodyEditor: ({ body }: { body: string }) => (
    <div data-testid="task-body-editor">{body}</div>
  ),
}))
vi.mock("@/lib/agent/berth-group", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readTaskGroup: (...args: unknown[]) => readTaskGroup(...args),
  startTask: (...args: unknown[]) => startTask(...args),
  postToMember: (...args: unknown[]) => postToMember(...args),
  ensureGroupWatch: (...args: unknown[]) => ensureGroupWatch(...args),
  finishTask: (...args: unknown[]) => finishTask(...args),
  listGroups: (...args: unknown[]) => listGroups(...args),
  assignTask: (...args: unknown[]) => assignTask(...args),
}))
vi.mock("@/lib/api", () => ({
  terminateTerminalSession: (...args: unknown[]) =>
    terminateTerminalSession(...args),
  readFileForEdit: (...args: unknown[]) => readFileForEdit(...args),
}))
vi.mock("@/lib/terminal/agent-panes", () => ({
  useAllAgentPanes: () => [
    {
      descriptor: { terminalId: "t1", targetRef: "ref-1" },
      state: "attention",
      since: 5_000,
    },
  ],
  useAgentPaneStore: (select: (state: { seen: object }) => unknown) =>
    select({ seen: {} }),
}))
vi.mock("@/components/project-management/group/pane-actions", () => ({
  usePaneActions: () => ({ jump, interrupt: vi.fn() }),
}))
vi.mock("@/hooks/use-agent-profiles", () => ({
  useAgentProfiles: () => ({ agents: [{ id: "claude", name: "Claude Code" }] }),
}))
vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => ({
    openFilePreview,
    openCommitDiff,
    openBranchDiff: vi.fn(),
    openTaskTab,
    closeFileTab,
  }),
}))
vi.mock("@/stores/app-workspace-store", () => {
  const state = () => ({
    allFolders: folders,
    // 正看着任务的 worktree 项目：收尾后应回到主项目。
    activeFolderId: 8,
    setActiveFolderId,
    refreshProjectMembers,
  })
  const useAppWorkspaceStore = (
    select: (s: ReturnType<typeof state>) => unknown
  ) => select(state())
  useAppWorkspaceStore.getState = state
  return { useAppWorkspaceStore }
})
vi.mock("@/stores/tab-store", () => ({
  useTabStore: { getState: () => ({ activateFolderWorkspace }) },
}))
vi.mock("@/stores/workspace-layout-store", () => ({
  useWorkspaceLayoutStore: { getState: () => ({ selectWorkspaceTab }) },
}))
vi.mock("@/stores/agent-launch-store", () => ({
  requestAgentLaunch: (...args: unknown[]) => requestAgentLaunch(...args),
}))
vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => (
    <pre>{children}</pre>
  ),
}))
vi.mock("@/components/agents/profile/agent-profile-icon", () => ({
  AgentProfileIcon: () => <span />,
}))
vi.mock("@/components/agent-icon", () => ({ AgentIcon: () => <span /> }))
// 工具栏行的槽位由阅读区外壳提供；这里直接就地渲染，验证任务页放了哪些操作
vi.mock("@/components/files/file-viewer-runtime", () => ({
  FileViewerToolbar: ({ children }: { children: React.ReactNode }) => children,
}))

import { TaskDetail } from "./task-detail"

const tab = {
  id: "task:7:10-01-demo",
  kind: "task",
  folderId: 7,
  taskDirName: "10-01-demo",
  title: "Ship it",
} as TaskWorkspaceTab

function view(extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    result: {
      taskDirName: "10-01-demo",
      title: "Ship it",
      state: "running",
      prd: "/repo/.berth/tasks/10-01-demo/prd.md",
      prdText: "# PRD body",
      branch: "demo",
      baseBranch: "dev",
      worktree: "/repo-demo",
      dirtyFiles: 2,
      behind: 3,
      diffstat: " 1 file changed, 1 insertion(+)",
      acceptance: { done: 1, total: 2, items: [] },
      steps: [
        {
          text: "S1 do it",
          checked: false,
          id: "S1",
          state: "committed",
          commit: null,
        },
      ],
      currentStep: null,
      commits: [{ hash: "abc1234", subject: "feat: x", step: "S1" }],
      unlinkedCommits: 0,
      ...extra,
    },
  }
}

const body = (ref: string) => ({
  target_ref: ref,
  agent: "claude",
  cwd: "/repo-demo",
  collect: true,
  derived: true,
  joined_seq: 2,
  joined_at: 2_000,
})

const member = {
  name: "claude-1",
  bodies: [body("ref-1")],
  joined_seq: 2,
  joined_at: 2_000,
  leftAt: null,
}

function group(extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    result: {
      name: "10-01-demo",
      nextAfter: 4,
      members: [member],
      delivery: { "3": "queued" },
      events: [
        {
          schema_version: 1,
          seq: 1,
          timestamp_ms: 1_000,
          kind: "system",
          event: "started",
          author: "berth",
          branch: "demo",
          base: "dev",
        },
        {
          schema_version: 1,
          seq: 2,
          timestamp_ms: 2_000,
          kind: "joined",
          author: "claude-1",
        },
        {
          schema_version: 1,
          seq: 3,
          timestamp_ms: 3_000,
          kind: "message",
          author: "user",
          to: "claude-1",
          text: "please do S1",
        },
        {
          schema_version: 1,
          seq: 4,
          timestamp_ms: 4_000,
          kind: "message",
          author: "claude-1",
          to: "user",
          source: "transcript",
          text: "S1 done",
          digest: "S1 done\n\n新提交：\nabc1234 feat: x",
          commits: ["abc1234 feat: x"],
          diffstat: "1 file changed",
        },
      ],
      ...extra,
    },
  }
}

function renderDetail(shown: TaskWorkspaceTab = tab) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TaskDetail tab={shown} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  for (const mock of [
    getTaskView,
    readTaskGroup,
    startTask,
    postToMember,
    ensureGroupWatch,
    requestAgentLaunch,
    setActiveFolderId,
    refreshProjectMembers,
    finishTask,
    changeTaskState,
    listGroups,
    assignTask,
    terminateTerminalSession,
    jump,
    openTaskTab,
    closeFileTab,
    activateFolderWorkspace,
    selectWorkspaceTab,
    readFileForEdit,
    openFilePreview,
    openCommitDiff,
    sendToAgent,
    createTask,
    saveTask,
  ]) {
    mock.mockReset()
  }
  ensureGroupWatch.mockResolvedValue({ ok: true, result: { running: true } })
  terminateTerminalSession.mockResolvedValue(undefined)
  listGroups.mockResolvedValue({
    ok: true,
    result: { groups: ["main"], worktrees: { main: "/repo" } },
  })
})

describe("TaskDetail", () => {
  it("assigns the task to another worktree group from the more menu", async () => {
    listGroups.mockResolvedValue({
      ok: true,
      result: {
        groups: ["main", "g-arch"],
        worktrees: { main: "/repo", "g-arch": "/repo-arch" },
      },
    })
    getTaskView.mockResolvedValue(view({ group: "main", worktree: null }))
    assignTask.mockResolvedValue({
      ok: true,
      result: { taskDirName: "10-01-demo", group: "g-arch" },
    })
    const user = userEvent.setup()
    renderDetail()
    await waitFor(() => expect(listGroups).toHaveBeenCalledWith(7, true))
    await user.click(
      await screen.findByRole("button", { name: "More actions" })
    )
    await user.click(
      await screen.findByRole("menuitemradio", { name: "repo-arch" })
    )
    await waitFor(() =>
      expect(assignTask).toHaveBeenCalledWith(7, "10-01-demo", "g-arch")
    )
  })

  it("abandons an open task from the more menu", async () => {
    getTaskView.mockResolvedValue(view({ state: "planning" }))
    changeTaskState.mockResolvedValue({
      ok: true,
      result: { state: "completed" },
    })
    const user = userEvent.setup()
    renderDetail()
    await user.click(
      await screen.findByRole("button", { name: "More actions" })
    )
    await user.click(
      await screen.findByRole("menuitem", { name: "Abandon task" })
    )
    await waitFor(() =>
      expect(changeTaskState).toHaveBeenCalledWith(7, "10-01-demo", "cancel")
    )
  })

  it("begins a planning task without creating an execution environment", async () => {
    getTaskView.mockResolvedValue(
      view({
        state: "planning",
        branch: null,
        baseBranch: null,
        worktree: null,
        commits: [],
      })
    )
    changeTaskState.mockResolvedValue({
      ok: true,
      result: { state: "running" },
    })
    renderDetail()
    fireEvent.click(
      await screen.findByRole("button", { name: "Approve plan and start" })
    )
    await waitFor(() =>
      expect(changeTaskState).toHaveBeenCalledWith(7, "10-01-demo", "begin")
    )
    await waitFor(() =>
      expect(sendToAgent).toHaveBeenCalledWith(
        expect.stringContaining("10-01-demo")
      )
    )
    expect(screen.getByText("# PRD body")).toBeVisible()
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
    expect(document.querySelector("[data-start-bar]")).toBeNull()
    expect(startTask).not.toHaveBeenCalled()
    expect(refreshProjectMembers).not.toHaveBeenCalled()
    expect(ensureGroupWatch).not.toHaveBeenCalled()
  })

  it("shows the task and where it runs, no git details", async () => {
    getTaskView.mockResolvedValue(
      view({
        group: "design-team",
        prd: "/repo/.berth/tasks/10-01-demo.md",
        branch: "hidden-feature-branch",
        baseBranch: "hidden-base",
        diffstat: "private git summary",
        commits: [{ hash: "abc1234", subject: "private commit", step: null }],
      })
    )
    renderDetail()
    expect(await screen.findByText("Steps 1/1")).toBeVisible()
    expect(screen.getByText("repo-demo")).toBeVisible()
    for (const text of [
      "design-team",
      "hidden-feature-branch",
      "hidden-base",
      "private git summary",
      "private commit",
    ]) {
      expect(screen.queryByText(text)).not.toBeInTheDocument()
    }
    expect(readTaskGroup).not.toHaveBeenCalled()
  })

  it("edits the body of a single-file task in place, not in a separate file", async () => {
    getTaskView.mockResolvedValue(
      view({ prd: "/repo/.berth/tasks/10-01-demo.md", prdText: "## 目标" })
    )
    renderDetail()
    await userEvent.click(
      await screen.findByRole("button", { name: "Edit full text" })
    )
    expect(screen.getByTestId("task-body-editor")).toHaveTextContent("## 目标")
    expect(screen.queryByText("Open task file")).not.toBeInTheDocument()
  })

  const FILE_STEPS = [
    {
      text: "ticked in the file",
      checked: true,
      id: "S1",
      state: "committed",
      commit: { hash: "0d99670abc", subject: "", step: "S1" },
      change: "a.rs",
      verify: "cargo test a",
    },
    {
      text: "next",
      checked: false,
      id: "S2",
      state: "todo",
      commit: null,
      change: "b.rs",
      verify: "cargo test b",
    },
  ]

  it("lays out stages, now, my idea, plan sections and steps in order", async () => {
    const prdText =
      "## 我的想法\n\n先记下来\n\n## 目标\n\n任务做完就归档\n\n## 现状\n\n- 现在：在做 S2\n- 需要你：确认 S1\n\n## 记录\n\n- S1 换了文件"
    getTaskView.mockResolvedValue(
      view({
        prd: "/repo/.berth/tasks/10-01-demo.md",
        prdText,
        steps: FILE_STEPS,
        currentStep: "S2",
      })
    )
    renderDetail()
    const now = await screen.findByText("在做 S2")
    const idea = screen.getByText("先记下来")
    const goal = screen.getByText("任务做完就归档")
    const step = screen.getByText("ticked in the file")
    for (const [before, after] of [
      [now, idea],
      [idea, goal],
      [goal, step],
    ]) {
      expect(
        before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    }
    expect(screen.getByText("确认 S1")).toBeVisible()
    expect(step.closest("li")!.dataset.stepState).toBe("awaiting")
    expect(screen.getByText("next").closest("li")!.dataset.stepState).toBe(
      "current"
    )
    // 做什么、改哪里、怎么验证点开才看；这一步的记录跟着它。
    expect(screen.queryByText("cargo test a")).not.toBeInTheDocument()
    await userEvent.click(step)
    expect(screen.getByText("cargo test a")).toBeVisible()
    expect(screen.getAllByText("S1 换了文件").length).toBeGreaterThan(0)
    await userEvent.click(screen.getByRole("button", { name: "0d99670" }))
    expect(openCommitDiff).toHaveBeenCalledWith("0d99670abc", undefined, "")
  })

  it("edits the plan on the task page and saves it to the task file", async () => {
    getTaskView.mockResolvedValue(
      view({
        prd: "/repo/.berth/tasks/10-01-demo.md",
        prdText: "正文",
        steps: FILE_STEPS,
      })
    )
    saveTask.mockResolvedValue({ ok: true, result: {} })
    renderDetail()
    await userEvent.click(
      await screen.findByRole("button", { name: "Edit plan" })
    )
    await userEvent.click(screen.getByRole("button", { name: "Add step" }))
    await userEvent.type(screen.getByLabelText("S3 Short title"), "New")
    await userEvent.type(screen.getByLabelText("S3 What to do"), "new")
    await userEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(saveTask).toHaveBeenCalledWith(7, "10-01-demo", {
        steps: [
          {
            id: "S1",
            do: "ticked in the file",
            change: "a.rs",
            verify: "cargo test a",
            commit: "0d99670abc",
          },
          { id: "S2", do: "next", change: "b.rs", verify: "cargo test b" },
          { id: "S3", title: "New", do: "new", change: "", verify: "" },
        ],
      })
    )
  })

  it("lets the user approve a finished step and skip another with a reason", async () => {
    getTaskView.mockResolvedValue(
      view({
        prd: "/repo/.berth/tasks/10-01-demo.md",
        prdText: "正文",
        steps: FILE_STEPS,
        currentStep: "S2",
      })
    )
    saveTask.mockResolvedValue({ ok: true, result: {} })
    renderDetail()
    await userEvent.click(
      await screen.findByRole("button", { name: "Approve" })
    )
    await waitFor(() => expect(saveTask).toHaveBeenCalledTimes(1))
    expect(saveTask.mock.calls[0][2].steps[0]).toMatchObject({
      id: "S1",
      status: "已确认",
    })
    expect(saveTask.mock.calls[0][2].steps[1].status).toBeUndefined()

    await userEvent.click(screen.getByRole("button", { name: "Skip" }))
    await userEvent.type(
      screen.getByLabelText("Why skip it (optional), Enter to confirm"),
      "not needed{Enter}"
    )
    await waitFor(() => expect(saveTask).toHaveBeenCalledTimes(2))
    expect(saveTask.mock.calls[1][2].steps[1]).toMatchObject({
      id: "S2",
      status: "已跳过",
      reason: "not needed",
    })

    // 退回：交给当前 Agent，让用户写原因。
    await userEvent.click(screen.getByRole("button", { name: "Send back" }))
    expect(sendToAgent).toHaveBeenCalledWith(
      expect.stringContaining("S1 of task 10-01-demo")
    )
  })

  it("saves my idea as a new version and marks what the latest version added", async () => {
    getTaskView.mockResolvedValue(
      view({
        state: "idea",
        prd: "/repo/.berth/tasks/10-01-demo.md",
        prdText: "## 我的想法\n\n第一段\n\n第二段",
        steps: [],
        ideaHistory: [
          { v: 1, at: "2026-11-25T10:00:00Z", text: "第一段" },
          { v: 2, at: "2026-11-26T10:00:00Z", text: "第一段\n\n第二段" },
        ],
      })
    )
    saveTask.mockResolvedValue({ ok: true, result: { version: 3 } })
    renderDetail()
    expect(await screen.findByText("new in v2")).toBeVisible()
    await userEvent.click(screen.getByText("第一段"))
    const area = screen.getByRole("textbox", { name: "My idea" })
    await userEvent.type(area, "\n\n第三段")
    await userEvent.click(screen.getByRole("button", { name: "Save as v3" }))
    await waitFor(() =>
      expect(saveTask).toHaveBeenCalledWith(7, "10-01-demo", {
        idea: "第一段\n\n第二段\n\n第三段",
        baseIdea: "第一段\n\n第二段",
      })
    )
  })

  it("offers the idea's ways out: plan with an Agent, just do it, or drop it", async () => {
    getTaskView.mockResolvedValue(
      view({
        state: "idea",
        prd: "/repo/.berth/tasks/10-01-demo.md",
        prdText: "## 我的想法\n\n记一下",
        steps: [],
      })
    )
    changeTaskState.mockResolvedValue({ ok: true, result: {} })
    renderDetail()
    await userEvent.click(
      await screen.findByRole("button", { name: "Ask Agent to plan" })
    )
    await userEvent.click(
      screen.getByRole("button", { name: "Ask Agent to plan from v1" })
    )
    expect(sendToAgent).toHaveBeenCalledTimes(2)
    expect(sendToAgent.mock.calls[0][0]).toContain("10-01-demo")
    await userEvent.click(screen.getByRole("button", { name: "Drop" }))
    await waitFor(() =>
      expect(changeTaskState).toHaveBeenCalledWith(7, "10-01-demo", "cancel")
    )
  })

  it("turns a leftover in the wrap-up into a new idea", async () => {
    getTaskView.mockResolvedValue(
      view({
        state: "completed",
        archived: true,
        prd: "/repo/.berth/tasks/10-01-demo.md",
        prdText:
          "## 完成总结\n\n- 结果：做完了\n- 学到：先测量\n- 遗留：失败时通知我",
      })
    )
    createTask.mockResolvedValue({
      ok: true,
      result: { taskDirName: "11-26-idea", prd: "/x.md" },
    })
    renderDetail()
    expect(await screen.findByText("做完了")).toBeVisible()
    expect(
      screen.getByText("Goes to the knowledge inbox on archive")
    ).toBeVisible()
    await userEvent.click(
      screen.getByRole("button", { name: "Turn into an idea" })
    )
    await waitFor(() =>
      expect(createTask).toHaveBeenCalledWith(7, {
        title: "失败时通知我",
        idea: "失败时通知我",
      })
    )
    expect(openTaskTab).toHaveBeenCalledWith({
      folderId: 7,
      taskDirName: "11-26-idea",
      title: "失败时通知我",
    })
    expect(screen.getByText("Turned into an idea")).toBeVisible()
  })

  it("opens a linked session, falling back to its snapshot when the source is gone", async () => {
    const session = {
      agent: "claude",
      id: "s1",
      title: "修标题",
      cwd: "/repo",
      snapshot: "/repo/.berth/local/task-sessions/10-01-demo/claude-s1.md",
    }
    getTaskView.mockResolvedValue(view({ sessions: [session] }))
    openSession.mockImplementation(
      async (_session: unknown, onUnavailable: () => void) => onUnavailable()
    )
    renderDetail()
    await userEvent.click(await screen.findByRole("button", { name: /修标题/ }))
    expect(openSession).toHaveBeenCalledWith(
      {
        agent: "claude",
        sessionId: "s1",
        cwd: "/repo",
        title: "修标题",
      },
      expect.any(Function)
    )
    expect(openFilePreview).toHaveBeenCalledWith(session.snapshot)
  })

  it("shows a legacy task's body read-only, once", async () => {
    getTaskView.mockResolvedValue(view({ prdText: "# 旧任务", steps: [] }))
    renderDetail()
    await screen.findByText("# 旧任务")
    expect(screen.queryByText("Edit plan")).not.toBeInTheDocument()
    expect(screen.getAllByText("# 旧任务")).toHaveLength(1)
  })

  it("completes and archives without terminating members or removing the environment", async () => {
    getTaskView.mockResolvedValue(view({ state: "running", commits: [] }))
    readTaskGroup.mockResolvedValue(group())
    changeTaskState.mockResolvedValue({
      ok: true,
      result: { state: "completed" },
    })
    renderDetail()
    fireEvent.click(
      await screen.findByRole("button", { name: "Complete and archive" })
    )
    await waitFor(() =>
      expect(changeTaskState).toHaveBeenCalledWith(7, "10-01-demo", "complete")
    )
    expect(terminateTerminalSession).not.toHaveBeenCalled()
    expect(finishTask).not.toHaveBeenCalled()
    expect(refreshProjectMembers).not.toHaveBeenCalled()
  })

  it("keeps a task tab and active worktree project in place after completion", async () => {
    getTaskView.mockResolvedValue(view({ state: "running", commits: [] }))
    readTaskGroup.mockResolvedValue(group())
    changeTaskState.mockResolvedValue({
      ok: true,
      result: { state: "completed" },
    })
    renderDetail({ ...tab, id: "task:8:10-01-demo", folderId: 8 })
    fireEvent.click(
      await screen.findByRole("button", { name: "Complete and archive" })
    )
    await waitFor(() =>
      expect(changeTaskState).toHaveBeenCalledWith(8, "10-01-demo", "complete")
    )
    expect(activateFolderWorkspace).not.toHaveBeenCalled()
    expect(closeFileTab).not.toHaveBeenCalled()
    expect(openTaskTab).not.toHaveBeenCalled()
    expect(selectWorkspaceTab).not.toHaveBeenCalled()
  })

  it("allows task completion even with dirty shared worktree files", async () => {
    getTaskView.mockResolvedValue(view({ state: "running", dirtyFiles: 2 }))
    readTaskGroup.mockResolvedValue(group())
    changeTaskState.mockResolvedValue({
      ok: true,
      result: { state: "completed" },
    })
    renderDetail()
    fireEvent.click(
      await screen.findByRole("button", { name: "Complete and archive" })
    )
    await waitFor(() => expect(changeTaskState).toHaveBeenCalledTimes(1))
    expect(terminateTerminalSession).not.toHaveBeenCalled()
    expect(finishTask).not.toHaveBeenCalled()
  })

  it("reopens archived tasks into execution without branch cleanup", async () => {
    getTaskView.mockResolvedValue(view({ state: "completed", archived: true }))
    readTaskGroup.mockResolvedValue(group())
    changeTaskState.mockResolvedValue({
      ok: true,
      result: { state: "running" },
    })
    renderDetail()
    fireEvent.click(await screen.findByRole("button", { name: "Reopen task" }))
    await waitFor(() =>
      expect(changeTaskState).toHaveBeenCalledWith(7, "10-01-demo", "reopen")
    )
    expect(terminateTerminalSession).not.toHaveBeenCalled()
    expect(finishTask).not.toHaveBeenCalled()
  })
})
