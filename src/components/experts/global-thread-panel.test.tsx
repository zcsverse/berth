import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type {
  ExpertChatWorkspaceTab,
  ThreadWorkspaceTab,
} from "@/lib/files/file-workspace-tab"

const runtimeBridgeOperation = vi.fn()
const openFilePreview = vi.fn()
const openThreadTab = vi.fn()
const startExpertThread = vi.fn()
const openExpertTab = vi.fn()
const closeThreadTab = vi.fn()
const updateThreadTabTitle = vi.fn()

vi.mock("@/lib/runtime-bridge", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runtimeBridgeOperation: (...args: unknown[]) =>
    runtimeBridgeOperation(...args),
}))

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  resolveWorkspaceReference: async (root: string, text: string) =>
    root ? [] : [{ kind: "file", abs_path: text, rel_path: text }],
}))

vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => ({ openFilePreview }),
}))

vi.mock("@/hooks/use-agent-profiles", async (original) => ({
  ...(await original<object>()),
  useAgentProfiles: () => ({
    agents: [{ id: "claude-code", name: "Claude", acp: true }],
  }),
}))

vi.mock("@/components/layout/sidebar/agent-launch", () => ({
  AgentLaunchShelfContent: ({
    launchLabel,
    launch,
    onClose,
  }: {
    launchLabel?: string
    launch?: (choice: {
      agentLaunchInputs: Record<string, string | boolean>
      providerId: number | null
      modelId: string | null
    }) => Promise<void>
    onClose: () => void
  }) => (
    <button
      type="button"
      onClick={async () => {
        await launch?.({
          agentLaunchInputs: {},
          providerId: null,
          modelId: "claude-opus-4",
        })
        onClose()
      }}
    >
      {launchLabel || "Apply"}
    </button>
  ),
}))

vi.mock("@/stores/app-workspace-store", () => {
  const state = {
    allFolders: [
      { id: 1, name: "berth-dev", path: "/repo/berth-dev", kind: "regular" },
      { id: 2, name: "trellis", path: "/repo/trellis", kind: "regular" },
    ],
    conversations: [],
  }
  const useAppWorkspaceStore = (selector: (s: typeof state) => unknown) =>
    selector(state)
  useAppWorkspaceStore.getState = () => state
  useAppWorkspaceStore.subscribe = () => () => {}
  return { useAppWorkspaceStore }
})

vi.mock("./expert-runtime-store", () => ({
  useGlobalExpertRuntimes: () => ({
    entries: [
      {
        id: "architect",
        name: "Architect",
        config: { agent: "claude-code", model: "claude-sonnet-4" },
        source: "global",
        globalConfig: { agent: "claude-code", model: "claude-sonnet-4" },
        localOverride: null,
      },
      {
        id: "reviewer",
        name: "Reviewer",
        config: { agent: "claude-code", model: "claude-sonnet-4" },
        source: "global",
        globalConfig: { agent: "claude-code", model: "claude-sonnet-4" },
        localOverride: null,
      },
    ],
    loaded: true,
    reload: vi.fn(),
  }),
}))

vi.mock("./member-avatar", () => ({
  MemberAvatar: ({ name }: { name: string }) => (
    <span data-testid="member-avatar">{name}</span>
  ),
}))

vi.mock("./thread-workspace-tabs", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  openThreadTab: (...args: unknown[]) => openThreadTab(...args),
  startExpertThread: (...args: unknown[]) => startExpertThread(...args),
  openExpertTab: (...args: unknown[]) => openExpertTab(...args),
  closeThreadTab: (...args: unknown[]) => closeThreadTab(...args),
  updateThreadTabTitle: (...args: unknown[]) => updateThreadTabTitle(...args),
}))

vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => (
    <div data-testid="markdown-response">{children}</div>
  ),
}))

import { GlobalThreadPanel } from "./global-thread-panel"

const SAMPLE_TAB: ExpertChatWorkspaceTab = {
  id: "expert-chat",
  kind: "expert-chat",
  threadName: "expert-architect-11111111",
  expertId: "architect",
  folderId: null,
  lifetime: "global",
  title: "Fix sidebar lag",
  description: "Fix sidebar lag",
  path: null,
  readonly: true,
  loading: false,
  saveState: "idle",
  saveError: null,
}

function renderPanel(
  tab: ExpertChatWorkspaceTab | ThreadWorkspaceTab = SAMPLE_TAB
) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <GlobalThreadPanel tab={tab} />
    </NextIntlClientProvider>
  )
}

describe("GlobalThreadPanel", () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  beforeEach(() => {
    runtimeBridgeOperation.mockImplementation(async ({ method, params }) => {
      if (method === "expert.globalDefaultDirGet") {
        return {
          ok: true,
          result: { configured: null, resolved: "/home/tester" },
          meta: null,
        }
      }
      if (method === "group.threads") {
        return {
          ok: true,
          result: {
            threads: [
              {
                name: "expert-architect-11111111",
                title: "Fix sidebar lag",
                cwd: "/repo/berth-dev",
                members: ["architect"],
                expert: "architect",
                status: "idle",
                updatedAt: Date.now() - 60_000,
                lastText: "All tests pass.",
              },
              {
                name: "expert-architect-22222222",
                title: "Design ACP threads",
                cwd: "/repo/trellis",
                members: ["architect"],
                expert: "architect",
                status: "idle",
                updatedAt: Date.now() - 120_000,
                lastText: "Old thread message",
              },
              {
                name: "expert-reviewer-99999999",
                title: "Unrelated reviewer thread",
                cwd: "/repo/berth-dev",
                members: ["reviewer"],
                expert: "reviewer",
                status: "idle",
                updatedAt: Date.now() - 30_000,
                lastText: "Should not show here",
              },
            ],
          },
          meta: null,
        }
      }
      if (method === "group.read") {
        if (params.name === "expert-architect-22222222") {
          return {
            ok: true,
            result: {
              name: "expert-architect-22222222",
              events: [
                {
                  schema_version: 1,
                  seq: 1,
                  timestamp_ms: 1000,
                  kind: "message",
                  author: "architect",
                  text: "Loaded history from session 2",
                },
              ],
              nextAfter: 1,
              members: [],
              delivery: {},
            },
            meta: null,
          }
        }
        return {
          ok: true,
          result: {
            name: "expert-architect-11111111",
            events: [
              {
                schema_version: 1,
                seq: 1,
                timestamp_ms: 1000,
                kind: "message",
                author: "user",
                text: "Check the build",
              },
              {
                schema_version: 1,
                seq: 2,
                timestamp_ms: 2000,
                kind: "system",
                event: "group_cwd",
                cwd: "/repo/berth-dev",
              },
              {
                schema_version: 1,
                seq: 3,
                timestamp_ms: 3000,
                kind: "message",
                author: "architect",
                text: "All tests pass.",
                steps: [{ text: "Running cargo test" }],
              },
              {
                schema_version: 1,
                seq: 4,
                timestamp_ms: 4000,
                kind: "system",
                event: "permission",
                author: "architect",
                reply_to: 1,
                text: "bash",
                input: { command: "rm -rf /tmp/demo" },
                options: [
                  { id: "allow_once", name: "Allow once", kind: "allow_once" },
                ],
              },
            ],
            nextAfter: 4,
            members: [
              {
                name: "architect",
                bodies: [],
                joined_seq: 1,
                joined_at: 1000,
                leftAt: null,
                busy: false,
              },
            ],
            delivery: {},
          },
          meta: null,
        }
      }
      if (method === "group.create") {
        return {
          ok: true,
          result: {
            name: params.name,
            title: params.title ?? null,
            cwd: params.cwd ?? null,
            members: [],
            expert: "architect",
            status: "idle",
            updatedAt: Date.now(),
            lastText: null,
          },
          meta: null,
        }
      }
      if (method === "group.approve") {
        return { ok: true, result: { seq: 5 }, meta: null }
      }
      if (method === "group.post") {
        return { ok: true, result: { seq: 6, text: params.text }, meta: null }
      }
      if (method === "group.settings") {
        return { ok: true, result: { cwd: params.cwd }, meta: null }
      }
      if (method === "group.member.settings") {
        return { ok: true, result: { ok: true }, meta: null }
      }
      return { ok: true, result: {}, meta: null }
    })
  })

  it("shows only current expert's history, switches session, opens new session tab, and switches cwd/model", async () => {
    const user = userEvent.setup()
    const { unmount } = renderPanel()

    expect(await screen.findByText("Check the build")).toBeVisible()
    // 右侧面板整块 select-none，回答要自己放开才能选字
    expect(
      screen.getByText("All tests pass.").closest(".select-text")
    ).toBeVisible()
    expect(screen.getByText("Running cargo test")).toBeVisible()
    expect(screen.getByText("rm -rf /tmp/demo")).toBeVisible()

    // 内联审批点击
    await user.click(screen.getByRole("button", { name: "Allow once" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "group.approve",
          params: expect.objectContaining({
            scope: "global",
            name: "expert-architect-11111111",
            request: 4,
            option: "allow_once",
          }),
        })
      )
    )

    // 打开「会话历史」下拉：仅显示 Architect 的 2 条会话，不显示 Reviewer 的会话
    await user.click(screen.getByRole("button", { name: "Sessions" }))
    expect(await screen.findByText("Design ACP threads")).toBeVisible()
    expect(screen.queryByText("Unrelated reviewer thread")).toBeNull()

    // 选历史会话：同一个标签切过去；宿主按 threadName 重新挂载
    await user.click(screen.getByText("Design ACP threads"))
    expect(openThreadTab).toHaveBeenCalledWith(
      "expert-architect-22222222",
      "Design ACP threads",
      "architect"
    )
    await user.type(screen.getByRole("textbox", { name: "Message" }), "half")
    unmount()
    const second = renderPanel({
      ...SAMPLE_TAB,
      threadName: "expert-architect-22222222",
    })
    expect(
      await screen.findByText("Loaded history from session 2")
    ).toBeVisible()
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("")
    second.unmount()
    // 切回来：没发出去的草稿还在
    renderPanel()
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("half")

    await user.click(screen.getByRole("button", { name: "New session" }))
    expect(startExpertThread).toHaveBeenCalledWith("architect")

    // 底栏切换目录（当前在 berth-dev，切到 trellis）
    await user.click(screen.getByRole("combobox", { name: "Directory" }))
    await user.click(await screen.findByRole("option", { name: "trellis" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "group.settings",
          params: expect.objectContaining({
            scope: "global",
            name: "expert-architect-11111111",
            cwd: "/repo/trellis",
          }),
        })
      )
    )

    // 底栏在线切换模型
    await user.click(screen.getByRole("button", { name: "Model" }))
    await user.click(await screen.findByRole("button", { name: "Apply" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "group.member.settings",
          params: expect.objectContaining({
            scope: "global",
            name: "expert-architect-11111111",
            member: "architect",
            model: "claude-opus-4",
          }),
        })
      )
    )
  })

  it("pauses polling while hidden and resumes with incremental seq cursor when visible again", async () => {
    vi.useFakeTimers()
    try {
      const readCalls: Array<{ name: string; after: number }> = []
      runtimeBridgeOperation.mockImplementation(async ({ method, params }) => {
        if (method === "expert.globalDefaultDirGet") {
          return {
            ok: true,
            result: { configured: null, resolved: "/home/tester" },
            meta: null,
          }
        }
        if (method === "group.threads") {
          return { ok: true, result: { threads: [] }, meta: null }
        }
        if (method === "group.read") {
          readCalls.push({
            name: String(params.name),
            after: Number(params.after ?? 0),
          })
          if (Number(params.after ?? 0) === 0) {
            return {
              ok: true,
              result: {
                name: params.name,
                events: [
                  {
                    schema_version: 1,
                    seq: 1,
                    timestamp_ms: 1000,
                    kind: "message",
                    author: "architect",
                    text: "Initial reply",
                  },
                ],
                nextAfter: 1,
                members: [
                  {
                    name: "architect",
                    bodies: [],
                    joined_seq: 1,
                    joined_at: 1000,
                    leftAt: null,
                    busy: true,
                  },
                ],
                delivery: {},
              },
              meta: null,
            }
          }
          // 增量轮询：返回 seq=2 新事件
          return {
            ok: true,
            result: {
              name: params.name,
              events:
                Number(params.after) < 2
                  ? [
                      {
                        schema_version: 1,
                        seq: 2,
                        timestamp_ms: 2000,
                        kind: "message",
                        author: "architect",
                        text: "Incremental reply",
                      },
                    ]
                  : [],
              nextAfter: 2,
              members: [
                {
                  name: "architect",
                  bodies: [],
                  joined_seq: 1,
                  joined_at: 1000,
                  leftAt: null,
                  busy: true,
                },
              ],
              delivery: {},
            },
            meta: null,
          }
        }
        return { ok: true, result: {}, meta: null }
      })

      const { rerender } = render(
        <NextIntlClientProvider locale="en" messages={en}>
          <GlobalThreadPanel tab={SAMPLE_TAB} visible={true} />
        </NextIntlClientProvider>
      )

      // 首次全量加载（after = 0）
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(readCalls).toEqual([
        { name: "expert-architect-11111111", after: 0 },
      ])
      expect(screen.getByText("Initial reply")).toBeVisible()

      // 可见且 busy 时，1500ms 后以 after = 1 增量拉取
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(readCalls).toEqual([
        { name: "expert-architect-11111111", after: 0 },
        { name: "expert-architect-11111111", after: 1 },
      ])
      expect(screen.getByText("Incremental reply")).toBeVisible()

      // 切到隐藏态：即使经过多个轮询周期也不再发 group.read
      rerender(
        <NextIntlClientProvider locale="en" messages={en}>
          <GlobalThreadPanel tab={SAMPLE_TAB} visible={false} />
        </NextIntlClientProvider>
      )
      const countWhenHidden = readCalls.length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4500)
      })
      expect(readCalls.length).toBe(countWhenHidden)

      // 恢复可见：按需增量刷新一次（after = 2）
      rerender(
        <NextIntlClientProvider locale="en" messages={en}>
          <GlobalThreadPanel tab={SAMPLE_TAB} visible={true} />
        </NextIntlClientProvider>
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(readCalls.at(-1)).toEqual({
        name: "expert-architect-11111111",
        after: 2,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("lets a group add experts and pick who gets the message", async () => {
    const user = userEvent.setup()
    const joined = ["architect"]
    runtimeBridgeOperation.mockImplementation(async ({ method, params }) => {
      if (method === "group.member.control") joined.push(params.member)
      return {
        ok: true,
        result:
          method === "group.threads"
            ? { threads: [] }
            : method === "group.read"
              ? {
                  events: [
                    {
                      seq: 1,
                      kind: "message",
                      author: "user",
                      to: "architect",
                      text: "Both of you",
                      idempotency_key: "k:architect",
                    },
                    {
                      seq: 2,
                      kind: "message",
                      author: "user",
                      to: "reviewer",
                      text: "Both of you",
                      idempotency_key: "k:reviewer",
                    },
                  ],
                  nextAfter: 2,
                  members: joined.map((name) => ({
                    name,
                    bodies: [],
                    leftAt: null,
                    busy: false,
                  })),
                  delivery: {},
                }
              : {},
        meta: null,
      }
    })
    renderPanel({
      ...SAMPLE_TAB,
      id: "thread:group-1",
      kind: "thread",
      threadName: "group-1",
      title: "Release crew",
    } as ThreadWorkspaceTab)
    // 同一次发给两人的只显示一条
    expect(await screen.findAllByText("Both of you")).toHaveLength(1)
    expect(screen.getByText("To Architect, Reviewer")).toBeVisible()

    await user.click(screen.getByRole("button", { name: "Add expert" }))
    await user.click(await screen.findByRole("button", { name: /Reviewer$/ }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "group.member.control",
          params: expect.objectContaining({
            name: "group-1",
            member: "reviewer",
            action: "join",
          }),
        })
      )
    )
    // 收件人跟上一条走；去掉一位后只发给剩下的
    await user.click(
      await screen.findByRole("button", { name: "Don't send to Reviewer" })
    )
    await user.type(screen.getByRole("textbox", { name: "Message" }), "hi")
    // Safari 用回车确认候选词：isComposing 已是 false，只有 keyCode 229；不能当成发送
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), {
      key: "Enter",
      keyCode: 229,
    })
    expect(runtimeBridgeOperation).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "group.post" })
    )
    await user.click(screen.getByRole("button", { name: "Send" }))
    expect(runtimeBridgeOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "group.post",
        params: expect.objectContaining({ to: ["architect"], text: "hi" }),
      })
    )
  })

  it("streams the answer, offers a retry on failure and opens changed files from the turn's own directory", async () => {
    const user = userEvent.setup()
    const message = (seq: number, rest: object) => ({
      schema_version: 1,
      seq,
      timestamp_ms: seq * 1000,
      kind: "message",
      ...rest,
    })
    const base = runtimeBridgeOperation.getMockImplementation()!
    let busy = false
    runtimeBridgeOperation.mockImplementation(async (call) =>
      call.method === "group.read"
        ? {
            ok: true,
            result: {
              name: "expert-architect-11111111",
              events: [
                message(1, { author: "user", to: "architect", text: "First" }),
                message(2, {
                  author: "architect",
                  reply_to: 1,
                  text: "Done",
                  root: "/work/tree",
                  steps: [
                    { text: "edit", kind: "edit", path: "a.ts", added: 1 },
                  ],
                }),
                message(3, { author: "user", to: "architect", text: "Second" }),
                message(4, {
                  author: "architect",
                  reply_to: 3,
                  event: "turn_failed",
                  text: "not signed in",
                }),
              ],
              nextAfter: 4,
              members: [
                {
                  name: "architect",
                  bodies: [],
                  leftAt: null,
                  busy,
                  log: busy ? { ask: 5, lines: [], text: "Partial" } : null,
                },
              ],
              delivery: {},
            },
            meta: null,
          }
        : base(call)
    )
    const { unmount } = renderPanel()
    await user.click(await screen.findByRole("button", { name: "Open a.ts" }))
    await waitFor(() =>
      expect(openFilePreview).toHaveBeenCalledWith("/work/tree/a.ts", {
        line: undefined,
        page: undefined,
      })
    )
    // 已经问过别的，旧回答不再给「重新回答」
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "group.post",
          params: expect.objectContaining({ to: "architect", text: "Second" }),
        })
      )
    )
    unmount()

    busy = true
    renderPanel()
    expect(await screen.findByText("Partial")).toBeVisible()
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()

    // 正在答时也能接着发（排队）；发过的话能放回输入框改，不盖掉草稿
    const input = screen.getByRole("textbox", { name: "Message" })
    expect(screen.getByRole("button", { name: "Stop" })).toBeVisible()
    await user.clear(input)
    await user.type(input, "draft")
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled()
    await user.click(screen.getAllByRole("button", { name: "Edit" })[0])
    expect(input).toHaveValue("draft\nFirst")
    expect(input).toHaveFocus()
  })
})
