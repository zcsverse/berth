import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type { FolderDetail } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  post: vi.fn(),
  read: vi.fn(),
  approve: vi.fn(),
  openThreadTab: vi.fn(),
  experts: [] as unknown[],
}))
vi.mock("@/lib/agent/berth-group", async (original) => ({
  ...(await original<object>()),
  listExpertRuntimes: async () => ({
    ok: true,
    result: { experts: mocks.experts },
  }),
  createGlobalThread: (...args: unknown[]) => mocks.create(...args),
  postGlobalThread: (...args: unknown[]) => mocks.post(...args),
  readGlobalThread: (...args: unknown[]) => mocks.read(...args),
  approveGlobalPermission: (...args: unknown[]) => mocks.approve(...args),
}))
vi.mock(
  "@/components/project-management/group/thread-workspace-tabs",
  async (original) => ({
    ...(await original<object>()),
    openThreadTab: (...args: unknown[]) => mocks.openThreadTab(...args),
  })
)

import { AgentRunStrip, useRunAgent } from "./agent-run"

const REMOTE = -1_000_003

let failure: string | null = null
function Harness({ folderId }: { folderId: number }) {
  const run = useRunAgent(folderId, "excalidraw")
  return (
    <>
      <button
        onClick={() =>
          void run({ prompt: "改图", label: "a.excalidraw" }).catch(
            (error: Error) => {
              failure = error.message
            }
          )
        }
      >
        go
      </button>
      <AgentRunStrip folderId={folderId} plugin="excalidraw" />
    </>
  )
}

async function run(folderId: number) {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <Harness folderId={folderId} />
    </NextIntlClientProvider>
  )
  await act(async () => {
    fireEvent.click(screen.getByText("go"))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  failure = null
  mocks.experts = [
    { id: "writer", name: "Writer", config: null },
    { id: "dev", name: "Dev", config: { agent: "tool" } },
  ]
  mocks.create.mockResolvedValue({ ok: true, result: {} })
  mocks.post.mockResolvedValue({ ok: true, result: { seq: 4 } })
  mocks.approve.mockResolvedValue({ ok: true, result: {} })
  useAppWorkspaceStore.setState({
    allFolders: [
      { id: 7, path: "/repo", name: "repo" },
      { id: REMOTE, path: "berth-device://1/repo", name: "far" },
    ] as unknown as FolderDetail[],
  })
})

describe("插件的 agent.run", () => {
  it("给配了 Agent 的专家开一条在项目目录里的对话，状态条能审批、能打开它", async () => {
    mocks.read.mockResolvedValue({
      ok: true,
      result: {
        name: "x",
        nextAfter: 6,
        members: [],
        delivery: { 4: "delivered" },
        events: [
          { seq: 4, kind: "message", author: "user", to: "dev", text: "改图" },
          {
            seq: 5,
            kind: "system",
            event: "permission",
            author: "dev",
            reply_to: 4,
            text: "Edit file",
            options: [{ id: "ok", name: "Allow", kind: "allow_once" }],
          },
        ],
      },
    })
    await run(7)
    expect(mocks.create).toHaveBeenCalledWith(
      expect.stringMatching(/^expert-dev-/),
      "a.excalidraw",
      "/repo"
    )
    const thread = mocks.create.mock.calls[0][0]
    expect(mocks.post).toHaveBeenCalledWith(thread, "改图", { to: "dev" })

    await act(async () => fireEvent.click(await screen.findByText("Allow")))
    expect(mocks.approve).toHaveBeenCalledWith(thread, 5, "ok")
    fireEvent.click(screen.getByText(en.AgentRun.view))
    expect(mocks.openThreadTab).toHaveBeenCalledWith(
      thread,
      "a.excalidraw",
      "dev"
    )
  })

  it("另一台设备上的项目明确拒绝，不建对话", async () => {
    await run(REMOTE)
    expect(failure).toBe(en.AgentRun.localOnly)
    expect(mocks.create).not.toHaveBeenCalled()
  })
})
