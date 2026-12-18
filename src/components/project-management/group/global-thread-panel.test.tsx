import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type { ThreadWorkspaceTab } from "@/lib/files/file-workspace-tab"

const runtimeBridgeOperation = vi.fn()
const openFilePreview = vi.fn()
const openThreadTab = vi.fn()
const openExpertTab = vi.fn()
const closeThreadTab = vi.fn()
const updateThreadTabTitle = vi.fn()

vi.mock("@/lib/runtime-bridge", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runtimeBridgeOperation: (...args: unknown[]) =>
    runtimeBridgeOperation(...args),
}))

vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => ({ openFilePreview }),
}))

vi.mock("@/hooks/use-agent-profiles", () => ({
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

vi.mock("./group-experts", () => ({
  useGlobalExpertRuntimes: () => ({
    entries: [
      {
        id: "architect",
        name: "Architect",
        config: { agent: "claude-code", model: "claude-sonnet-4" },
        source: "global",
        globalConfig: { agent: "claude-code", model: "claude-sonnet-4" },
        localOverride: null,
        projectOverride: null,
      },
      {
        id: "reviewer",
        name: "Reviewer",
        config: { agent: "claude-code", model: "claude-sonnet-4" },
        source: "global",
        globalConfig: { agent: "claude-code", model: "claude-sonnet-4" },
        localOverride: null,
        projectOverride: null,
      },
    ],
    loaded: true,
    reload: vi.fn(),
  }),
}))

vi.mock("./group-timeline", () => ({
  MemberAvatar: ({ name }: { name: string }) => (
    <span data-testid="member-avatar">{name}</span>
  ),
}))

vi.mock("./thread-workspace-tabs", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  openThreadTab: (...args: unknown[]) => openThreadTab(...args),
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

const SAMPLE_TAB: ThreadWorkspaceTab = {
  id: "thread:expert-architect-11111111",
  kind: "thread",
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
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <GlobalThreadPanel tab={SAMPLE_TAB} />
      </NextIntlClientProvider>
    )

    expect(await screen.findByText("Check the build")).toBeVisible()
    expect(screen.getByText("All tests pass.")).toBeVisible()
    expect(screen.getByText("1 step")).toBeVisible()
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

    // 切换到历史会话 2 并加载历史消息
    await user.click(screen.getByText("Design ACP threads"))
    expect(
      await screen.findByText("Loaded history from session 2")
    ).toBeVisible()

    // 点击「+ 新会话」为当前专家新建并行会话 Tab
    await user.click(screen.getByRole("button", { name: "New session" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "group.create",
          params: expect.objectContaining({ scope: "global" }),
        })
      )
    )
    expect(openThreadTab).toHaveBeenCalledWith(
      expect.stringMatching(/^expert-architect-/),
      "Architect",
      "architect"
    )

    // 底栏切换目录（会话 2 当前在 trellis，切到 berth-dev）
    await user.click(screen.getByRole("combobox", { name: "Directory" }))
    await user.click(await screen.findByRole("option", { name: "berth-dev" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "group.settings",
          params: expect.objectContaining({
            scope: "global",
            name: "expert-architect-22222222",
            cwd: "/repo/berth-dev",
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
            name: "expert-architect-22222222",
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
})
