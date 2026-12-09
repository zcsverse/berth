import { act, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DbConversationDetail } from "@/lib/types"

const api = vi.hoisted(() => ({
  getFolderConversation: vi.fn(),
  getConversationSourceRevision: vi.fn(),
}))
vi.mock("@/lib/api", () => api)

import { boundedDeviceReplica } from "@/lib/replica/bounded-device-replica"
import { resetConversationRuntimeStore } from "@/stores/conversation-runtime-store"
import {
  LIVE_POLL_MS,
  loadTranscript,
  mergeConversationDetail,
  transcriptDetailOf,
  useTranscriptDetail,
  useTranscriptLiveSync,
  useTranscriptViewStore,
  watchSourceRevision,
} from "./transcript-view-store"

const detail = (revision: string) =>
  ({ turns: [], source_revision: revision }) as unknown as DbConversationDetail

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  boundedDeviceReplica.clearAll()
  resetConversationRuntimeStore()
})

describe("transcript live sync", () => {
  it("refetches only when the source revision changes, once per session", async () => {
    vi.useFakeTimers()
    api.getFolderConversation.mockResolvedValueOnce(detail("r1"))
    api.getConversationSourceRevision.mockResolvedValue("r1")

    const { unmount } = renderHook(() => {
      useTranscriptDetail(42)
      // 两个视图订阅同一会话，只应有一个轮询
      useTranscriptLiveSync(42)
      useTranscriptLiveSync(42)
    })
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(transcriptDetailOf(42)?.source_revision).toBe("r1")

    await act(() => vi.advanceTimersByTimeAsync(LIVE_POLL_MS))
    expect(api.getConversationSourceRevision).toHaveBeenCalledTimes(1)
    expect(api.getFolderConversation).toHaveBeenCalledTimes(1)

    api.getConversationSourceRevision.mockResolvedValue("r2")
    api.getFolderConversation.mockResolvedValueOnce(detail("r2"))
    await act(() => vi.advanceTimersByTimeAsync(LIVE_POLL_MS))
    expect(api.getFolderConversation).toHaveBeenCalledTimes(2)
    expect(transcriptDetailOf(42)?.source_revision).toBe("r2")

    unmount()
    await act(() => vi.advanceTimersByTimeAsync(LIVE_POLL_MS * 3))
    expect(api.getConversationSourceRevision).toHaveBeenCalledTimes(2)
  })
})

describe("shared source revision watch", () => {
  it("queries the revision once per tick for all listeners and reloads only stale ones", async () => {
    vi.useFakeTimers()
    api.getConversationSourceRevision.mockResolvedValue("r2")
    const stale = { current: () => "r1", reload: vi.fn(async () => {}) }
    const fresh = { current: () => "r2", reload: vi.fn(async () => {}) }
    const unloaded = { current: () => null, reload: vi.fn(async () => {}) }
    const stops = [stale, fresh, unloaded].map((listener) =>
      watchSourceRevision(7, listener)
    )

    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS)
    expect(api.getConversationSourceRevision).toHaveBeenCalledTimes(1)
    expect(stale.reload).toHaveBeenCalledTimes(1)
    expect(fresh.reload).not.toHaveBeenCalled()
    expect(unloaded.reload).not.toHaveBeenCalled()

    stops.forEach((stop) => stop())
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS * 3)
    expect(api.getConversationSourceRevision).toHaveBeenCalledTimes(1)
  })
})

describe("transcript reading level default", () => {
  it("uses the last chosen level for newly opened sessions and persists it", () => {
    const { updateView } = useTranscriptViewStore.getState()
    updateView(1, (view) => ({ ...view, level: "full" }))
    expect(window.localStorage.getItem("berth.transcript.level")).toBe("full")
    // 另一个会话只改筛选，不应改动默认模式
    updateView(2, (view) => ({ ...view, query: "x" }))
    expect(useTranscriptViewStore.getState().views[2].level).toBe("full")
    expect(window.localStorage.getItem("berth.transcript.level")).toBe("full")
  })
})

describe("incremental transcript sync (FR-B04)", () => {
  it("merges delta turns identically to a full fetch (AC-B07)", async () => {
    const turn0 = {
      id: "t0",
      role: "user",
      blocks: [{ type: "text", text: "hi" }],
    }
    const turn1 = {
      id: "t1",
      role: "assistant",
      blocks: [{ type: "text", text: "hello" }],
    }
    const turn2 = {
      id: "t2",
      role: "user",
      blocks: [{ type: "text", text: "next" }],
    }
    const context = [
      { source: "system", name: "AGENTS.md", tokens: 10, text: "rules" },
    ]

    const base = {
      summary: { id: 88, title: "Long", message_count: 2 },
      turns: [turn0, turn1],
      context,
      source_revision: "r1",
      source_epoch: "epoch-2",
      transcript_watermark: 100,
    } as unknown as DbConversationDetail

    const deltaResponse = {
      summary: { id: 88, title: "Long", message_count: 3 },
      turns: [turn2],
      context: [],
      source_revision: "r2",
      source_epoch: "epoch-3",
      transcript_watermark: 150,
      full: false,
      after_turn_index: 2,
    } as unknown as DbConversationDetail

    const fullExpected = {
      summary: { id: 88, title: "Long", message_count: 3 },
      turns: [turn0, turn1, turn2],
      context,
      source_revision: "r2",
      source_epoch: "epoch-3",
      transcript_watermark: 150,
    } as unknown as DbConversationDetail

    expect(mergeConversationDetail(base, deltaResponse)).toEqual(fullExpected)

    // 通过 loadTranscript 验证第二次 force 刷新携带 afterTurnIndex + sourceEpoch 并原地合并
    api.getFolderConversation.mockResolvedValueOnce(base)
    await loadTranscript(88, true)
    expect(api.getFolderConversation).toHaveBeenLastCalledWith(88)

    api.getFolderConversation.mockResolvedValueOnce(deltaResponse)
    await loadTranscript(88, true)
    expect(api.getFolderConversation).toHaveBeenLastCalledWith(88, {
      afterTurnIndex: 2,
      sourceEpoch: "epoch-2",
    })
    expect(transcriptDetailOf(88)).toEqual(fullExpected)
  })

  it("replaces whole detail when backend falls back to full=true", () => {
    const base = {
      summary: { id: 89, title: "Truncated", message_count: 2 },
      turns: [{ id: "old-0" }, { id: "old-1" }],
      context: [{ source: "system", tokens: 1, text: "old" }],
      source_epoch: "epoch-old",
    } as unknown as DbConversationDetail

    const fallbackFull = {
      summary: { id: 89, title: "Truncated", message_count: 1 },
      turns: [{ id: "new-0" }],
      context: [{ source: "system", tokens: 1, text: "new" }],
      source_epoch: "epoch-new",
      full: true,
    } as unknown as DbConversationDetail

    const merged = mergeConversationDetail(base, fallbackFull)
    expect(merged.turns).toEqual([{ id: "new-0" }])
    expect(merged.context).toEqual([
      { source: "system", tokens: 1, text: "new" },
    ])
    expect(merged.source_epoch).toBe("epoch-new")
    expect("full" in merged).toBe(false)
  })

  it("renders bounded replica immediately after memory reset and catches up via delta (AC-B08)", async () => {
    const turn0 = {
      id: "t0",
      role: "user",
      blocks: [{ type: "text", text: "q" }],
    }
    const turn1 = {
      id: "t1",
      role: "assistant",
      blocks: [{ type: "text", text: "a" }],
    }
    const initial = {
      summary: {
        id: 91,
        folder_id: -2000001,
        title: "Remote",
        message_count: 1,
      },
      turns: [turn0],
      source_revision: "r1",
      source_epoch: "ep-1",
    } as unknown as DbConversationDetail

    api.getFolderConversation.mockResolvedValueOnce(initial)
    await loadTranscript(91, true)
    expect(transcriptDetailOf(91)?.turns).toHaveLength(1)

    // 模拟重启客户端：清空内存 runtime store，保留有界本地镜像
    resetConversationRuntimeStore()
    expect(transcriptDetailOf(91)).toBeNull()

    let resolveDelta!: (d: DbConversationDetail) => void
    api.getFolderConversation.mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveDelta = resolve
        })
    )

    const pending = loadTranscript(91)
    // 网络响应返回前已 0ms 呈现镜像中的第 1 轮
    expect(transcriptDetailOf(91)?.turns).toEqual([turn0])
    expect(api.getFolderConversation).toHaveBeenLastCalledWith(91, {
      afterTurnIndex: 1,
      sourceEpoch: "ep-1",
    })

    resolveDelta({
      summary: {
        id: 91,
        folder_id: -2000001,
        title: "Remote",
        message_count: 2,
      },
      turns: [turn1],
      source_revision: "r2",
      source_epoch: "ep-2",
      full: false,
      after_turn_index: 1,
    } as unknown as DbConversationDetail)
    await pending

    expect(transcriptDetailOf(91)?.turns).toEqual([turn0, turn1])
    expect(transcriptDetailOf(91)?.source_epoch).toBe("ep-2")
  })
})
