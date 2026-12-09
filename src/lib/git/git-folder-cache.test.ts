import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const gitStatus = vi.fn()
const gitLog = vi.fn()

vi.mock("@/lib/api", () => ({
  gitStatus: (...args: unknown[]) => gitStatus(...args),
  gitLog: (...args: unknown[]) => gitLog(...args),
}))

import {
  GIT_FOLDER_CACHE_TTL_MS,
  invalidateGitFolderCache,
  loadCachedGitLog,
  loadCachedGitStatus,
  peekCachedGitLog,
  peekCachedGitStatus,
} from "@/lib/git/git-folder-cache"

beforeEach(() => {
  invalidateGitFolderCache()
  gitStatus.mockReset().mockResolvedValue([{ file: "a.ts", status: " M" }])
  gitLog.mockReset().mockResolvedValue({ entries: [], has_upstream: false })
})

afterEach(() => {
  vi.useRealTimers()
})

describe("git folder cache", () => {
  it("reuses status for the same path and flag", async () => {
    await loadCachedGitStatus("/repo", true)
    await loadCachedGitStatus("/repo", true)
    expect(gitStatus).toHaveBeenCalledTimes(1)
    expect(peekCachedGitStatus("/repo", true)).toEqual([
      { file: "a.ts", status: " M" },
    ])
    await loadCachedGitStatus("/repo", false)
    expect(gitStatus).toHaveBeenCalledTimes(2)
  })

  it("shares log pages by args and drops them on invalidate", async () => {
    await loadCachedGitLog("/repo", { limit: 100 })
    await loadCachedGitLog("/repo", { limit: 100 })
    expect(gitLog).toHaveBeenCalledTimes(1)
    invalidateGitFolderCache("/repo")
    expect(peekCachedGitLog("/repo", { limit: 100 })).toBeUndefined()
    await loadCachedGitLog("/repo", { limit: 100 })
    expect(gitLog).toHaveBeenCalledTimes(2)
  })

  it("AC-008: 切走 30 秒内切回复用 60s 软缓存且提供同步快照供 SWR 首帧渲染", async () => {
    vi.useFakeTimers()
    expect(GIT_FOLDER_CACHE_TTL_MS).toBe(60_000)

    const initial = {
      entries: [{ hash: "abc1234", full_hash: "abc1234", message: "init" }],
      has_upstream: true,
    }
    gitLog.mockResolvedValueOnce(initial)

    await loadCachedGitLog("/repo-swr", { limit: 100 })
    expect(peekCachedGitLog("/repo-swr", { limit: 100 })).toEqual(initial)

    // 30 秒后仍在 60s TTL 内：不重复发 RPC，且同步快照立即可读
    vi.advanceTimersByTime(30_000)
    const reused = await loadCachedGitLog("/repo-swr", { limit: 100 })
    expect(reused).toEqual(initial)
    expect(gitLog).toHaveBeenCalledTimes(1)

    // 超过 60s TTL 后：仍能同步 peek 旧快照用于 SWR 首帧，后台发新请求更新
    vi.advanceTimersByTime(35_000)
    expect(peekCachedGitLog("/repo-swr", { limit: 100 })).toEqual(initial)
    const updated = {
      entries: [{ hash: "def5678", full_hash: "def5678", message: "next" }],
      has_upstream: true,
    }
    gitLog.mockResolvedValueOnce(updated)
    const refreshed = await loadCachedGitLog("/repo-swr", { limit: 100 })
    expect(refreshed).toEqual(updated)
    expect(gitLog).toHaveBeenCalledTimes(2)
    expect(peekCachedGitLog("/repo-swr", { limit: 100 })).toEqual(updated)
  })

  it("AC-009: invalidateGitFolderCache 失效后下一次加载返回最新提交记录", async () => {
    gitLog
      .mockResolvedValueOnce({
        entries: [{ hash: "111", full_hash: "111", message: "old" }],
        has_upstream: false,
      })
      .mockResolvedValueOnce({
        entries: [{ hash: "222", full_hash: "222", message: "new" }],
        has_upstream: false,
      })

    const first = await loadCachedGitLog("/repo-inv", { limit: 100 })
    expect(first.entries[0]?.hash).toBe("111")

    invalidateGitFolderCache("/repo-inv")
    expect(peekCachedGitLog("/repo-inv", { limit: 100 })).toBeUndefined()

    const second = await loadCachedGitLog("/repo-inv", { limit: 100 })
    expect(second.entries[0]?.hash).toBe("222")
    expect(gitLog).toHaveBeenCalledTimes(2)
  })
})
