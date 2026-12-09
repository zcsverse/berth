import { describe, expect, it, vi } from "vitest"
import {
  composeHistoryReplayBytes,
  createTerminalHistoryLoader,
  type HistoryLoaderTerminal,
} from "./terminal-history-loader"
import type { TerminalHistoryPage, TerminalSnapshot } from "./terminal-stream"

const enc = new TextEncoder()
const dec = new TextDecoder()

function makeSnapshot(
  ansi: string,
  historyTotalLines = 1000
): TerminalSnapshot {
  return {
    terminalId: "berth-device://1#term-1",
    backendInstanceId: "backend-1",
    sequence: 42,
    rows: 24,
    cols: 80,
    ansi: enc.encode(ansi),
    historyTruncated: false,
    historyTotalLines,
    historyIncludedLines: 24,
    status: "running",
    exitCode: null,
    exitedAt: null,
    lastKnownCwd: null,
  }
}

function createFakeTerminal(initialBaseY = 24) {
  let content = ""
  const state = {
    type: "normal" as "normal" | "alternate",
    viewportY: initialBaseY,
    baseY: initialBaseY,
  }
  const term: HistoryLoaderTerminal = {
    reset: vi.fn(() => {
      content = ""
      state.baseY = 0
      state.viewportY = 0
    }),
    write: vi.fn((data: Uint8Array, cb?: () => void) => {
      content += dec.decode(data)
      state.baseY = Math.max(0, content.split("\r\n").length - 1)
      cb?.()
    }),
    scrollToLine: vi.fn((line: number) => {
      state.viewportY = line
    }),
    scrollToBottom: vi.fn(() => {
      state.viewportY = state.baseY
    }),
    buffer: { active: state },
  }
  return { term, state, getContent: () => content }
}

describe("terminal-history-loader", () => {
  it("AC-B03: 按旧到新顺序拼接多页历史、首屏快照与后续实时输出", () => {
    const combined = composeHistoryReplayBytes(
      [enc.encode("\x1b[0mline-1\r\nline-2"), enc.encode("\x1b[0mline-3")],
      enc.encode("screen-4"),
      [enc.encode("\r\nlive-5")]
    )
    expect(dec.decode(combined)).toBe(
      "\x1b[0mline-1\r\nline-2\r\n\x1b[0mline-3\r\nscreen-4\r\nlive-5"
    )
  })

  it("AC-B03: 向上滚动接近顶部时按页懒加载并保持当前视口行号锚定", async () => {
    const { term, state, getContent } = createFakeTerminal(10)
    let remaining = 2
    const pages: TerminalHistoryPage[] = [
      {
        terminalId: "berth-device://1#term-1",
        ansi: enc.encode("\x1b[0mhist-2\r\nhist-3"),
        linesReturned: 2,
        totalHistoryLines: 100,
        nextBeforeOffset: 26,
        hasMore: true,
      },
      {
        terminalId: "berth-device://1#term-1",
        ansi: enc.encode("\x1b[0mhist-0\r\nhist-1"),
        linesReturned: 2,
        totalHistoryLines: 100,
        nextBeforeOffset: 28,
        hasMore: false,
      },
    ]
    const fetchPage = vi.fn(async () => {
      remaining -= 1
      return pages.shift() ?? null
    })
    const onBeforeRepaint = vi.fn()
    const onAfterRepaint = vi.fn()

    const loader = createTerminalHistoryLoader({
      term,
      fetchPage,
      hasMoreHistory: () => remaining > 0,
      onBeforeRepaint,
      onAfterRepaint,
      idlePrefetchDelayMs: 60_000,
    })

    loader.onSnapshotPainted(makeSnapshot("screen-a\r\nscreen-b"))
    loader.recordLiveOutput(enc.encode("\r\nlive-c"))

    // 模拟用户向上滚动到距顶部 2 行（<= 5）
    state.baseY = 2
    state.viewportY = 2
    // 明确不在底部：baseY = 5, viewportY = 2
    state.baseY = 5
    loader.handleScroll()
    await vi.waitFor(() => {
      expect(onAfterRepaint).toHaveBeenCalledTimes(1)
    })

    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(onBeforeRepaint).toHaveBeenCalledTimes(1)
    expect(getContent()).toBe(
      "\x1b[0mhist-2\r\nhist-3\r\nscreen-a\r\nscreen-b\r\nlive-c"
    )
    // 再拉更早一页，验证顺序从旧到新不颠倒
    await loader.loadNextPage()
    expect(getContent()).toBe(
      "\x1b[0mhist-0\r\nhist-1\r\n\x1b[0mhist-2\r\nhist-3\r\nscreen-a\r\nscreen-b\r\nlive-c"
    )
    loader.dispose()
  })

  it("AC-B02: 首屏绘制完成后空闲静默预取 1 页，不一次性拉完所有历史", async () => {
    vi.useFakeTimers()
    try {
      const { term } = createFakeTerminal(24)
      const fetchPage = vi.fn(async () => ({
        terminalId: "berth-device://1#term-1",
        ansi: enc.encode("\x1b[0mprefetched-1"),
        linesReturned: 1,
        totalHistoryLines: 5000,
        nextBeforeOffset: 25,
        hasMore: true,
      }))
      const loader = createTerminalHistoryLoader({
        term,
        fetchPage,
        hasMoreHistory: () => true,
        onBeforeRepaint: vi.fn(),
        onAfterRepaint: vi.fn(),
        idlePrefetchDelayMs: 500,
      })

      loader.onSnapshotPainted(makeSnapshot("screen-now", 5000))
      expect(fetchPage).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(500)
      expect(fetchPage).toHaveBeenCalledTimes(1)

      // 再次推进时间不应继续无限预取
      await vi.advanceTimersByTimeAsync(5000)
      expect(fetchPage).toHaveBeenCalledTimes(1)
      loader.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
