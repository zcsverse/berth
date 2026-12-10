import { renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type {
  DbConversationDetail,
  ProjectSessionOverviewItem,
} from "@/lib/types"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"
import { clearTrajectoryCache, useTrajectory } from "./use-trajectory"

const mocks = vi.hoisted(() => ({
  listProjectSessionOverview: vi.fn(),
  resolveProjectAgentSession: vi.fn(),
  loadTranscript: vi.fn(() => Promise.resolve()),
  retainLiveTranscript: vi.fn(() => () => {}),
  isLiveTranscriptWatched: vi.fn(() => false),
  transcriptDetailOf: vi.fn((): DbConversationDetail | null => null),
}))

vi.mock("@/hooks/use-agent-profiles", () => ({
  useAgentProfiles: () => ({ fresh: true }),
  agentTypeForTool: () => "claude_code",
}))

vi.mock("@/lib/api", () => ({
  listProjectSessionOverview: mocks.listProjectSessionOverview,
  resolveProjectAgentSession: mocks.resolveProjectAgentSession,
}))

vi.mock("@/sessions/transcript-view-store", () => ({
  exchangesOf: () => [],
  loadTranscript: mocks.loadTranscript,
  retainLiveTranscript: mocks.retainLiveTranscript,
  isLiveTranscriptWatched: mocks.isLiveTranscriptWatched,
  transcriptDetailOf: mocks.transcriptDetailOf,
}))

function sessionItem(
  overrides: Partial<ProjectSessionOverviewItem> = {}
): ProjectSessionOverviewItem {
  return {
    agent: "claude",
    sessionId: "sess-1",
    conversationId: 101,
    cwd: "/repo/a",
    title: "Test Session",
    groupName: null,
    liveMember: "dev",
    updatedAt: Date.now(),
    ...overrides,
  } as ProjectSessionOverviewItem
}

beforeEach(() => {
  clearTrajectoryCache()
  useConversationRuntimeStore.setState({ byConversationId: new Map() })
  mocks.listProjectSessionOverview.mockReset()
  mocks.resolveProjectAgentSession.mockReset()
  mocks.loadTranscript.mockReset().mockResolvedValue(undefined)
  mocks.retainLiveTranscript.mockReset().mockReturnValue(() => {})
  mocks.isLiveTranscriptWatched.mockReset().mockReturnValue(false)
  mocks.transcriptDetailOf.mockReset().mockReturnValue(null)
})

describe("useTrajectory", () => {
  it("AC-006: 首页隐藏状态（enabled=false）下切换工作区不发起 overview 或 transcript 请求", async () => {
    const familyA = [{ id: 1, path: "/repo/a" }]
    const familyB = [{ id: 2, path: "/repo/b" }]
    const accept = () => true

    const { rerender } = renderHook(
      ({ folderId, family, enabled }) =>
        useTrajectory(folderId, family, "k1", accept, enabled),
      {
        initialProps: { folderId: 1, family: familyA, enabled: false },
      }
    )

    rerender({ folderId: 2, family: familyB, enabled: false })
    rerender({ folderId: 1, family: familyA, enabled: false })

    expect(mocks.listProjectSessionOverview).not.toHaveBeenCalled()
    expect(mocks.loadTranscript).not.toHaveBeenCalled()
    expect(mocks.retainLiveTranscript).not.toHaveBeenCalled()
  })

  it("AC-007: 切回已缓存项目时保留轨迹列表，且不重复 force 全量拉取已保活的 live 会话", async () => {
    const itemA = sessionItem({
      sessionId: "sess-a",
      conversationId: 201,
      cwd: "/repo/a",
      liveMember: "dev",
    })
    mocks.listProjectSessionOverview.mockResolvedValue({ items: [itemA] })

    const familyA = [{ id: 1, path: "/repo/a" }]
    const familyB = [{ id: 2, path: "/repo/b" }]
    const accept = () => true

    // 首次可见加载项目 A（无本地缓存）
    const { result, rerender } = renderHook(
      ({ folderId, family, enabled }) =>
        useTrajectory(folderId, family, "k1", accept, enabled),
      {
        initialProps: { folderId: 1, family: familyA, enabled: true },
      }
    )

    await waitFor(() => {
      expect(result.current).toHaveLength(1)
    })
    expect(mocks.loadTranscript).toHaveBeenCalledWith(201, true)
    expect(mocks.retainLiveTranscript).toHaveBeenCalledWith(201)

    // 模拟 201 已有缓存详情且仍在被 retainLiveTranscript 监听
    mocks.loadTranscript.mockClear()
    mocks.transcriptDetailOf.mockReturnValue({
      summary: { id: 201 },
      turns: [],
    } as unknown as DbConversationDetail)
    mocks.isLiveTranscriptWatched.mockReturnValue(true)

    // 切去项目 B（假设 B 尚未有 overview 返回），再切回项目 A
    mocks.listProjectSessionOverview.mockImplementation(
      () => new Promise(() => {})
    )
    rerender({ folderId: 2, family: familyB, enabled: true })
    rerender({ folderId: 1, family: familyA, enabled: true })

    // 切回项目 A 立即呈现缓存的轨迹列表（不闪空）
    expect(result.current).toHaveLength(1)
    expect(result.current[0].item.sessionId).toBe("sess-a")
    // 不重复调用 loadTranscript(201, true)
    expect(mocks.loadTranscript).not.toHaveBeenCalled()
  })
})
