/**
 * 首屏优先（Viewport First）终端的历史 scrollback 懒加载器：
 * - 向上滚动接近顶部时按页（默认 500 行）向前拉取并无缝拼接到 xterm 顶部；
 * - 首屏完成后在通道空闲时静默预取最近 1 页，减少首次上滚等待；
 * - 严格保持拼接顺序（旧 -> 新）与当前视口行号锚定，不出现错位或顺序颠倒。
 */

import type { TerminalHistoryPage, TerminalSnapshot } from "./terminal-stream"

const DEFAULT_HISTORY_PAGE_SIZE = 500
const SCROLL_TOP_THRESHOLD_LINES = 5
const IDLE_PREFETCH_DELAY_MS = 600
const MAX_LIVE_TAIL_BYTES = 512 * 1024
/** 单个终端前端历史分页缓存上限（2 MiB），防止无限上滚撑爆主页面 Renderer 内存。 */
const MAX_HISTORY_CACHE_BYTES = 2 * 1024 * 1024
const CRLF = new Uint8Array([0x0d, 0x0a])

export interface HistoryLoaderTerminal {
  reset: () => void
  write: (data: Uint8Array, callback?: () => void) => void
  scrollToLine: (line: number) => void
  scrollToBottom: () => void
  buffer: {
    active: {
      type: "normal" | "alternate"
      viewportY: number
      baseY: number
    }
  }
}

export interface TerminalHistoryLoaderOptions {
  term: HistoryLoaderTerminal
  /** 按页向服务端拉取历史；返回 null 表示无更多历史或当前不可拉取。 */
  fetchPage: (limit: number) => Promise<TerminalHistoryPage | null>
  /** 是否仍有未加载的历史行。 */
  hasMoreHistory: () => boolean
  /** 重绘前暂停实时输出交付，防止 live chunk 与 reset/replay 交错。 */
  onBeforeRepaint: () => void
  /** 重绘后恢复实时输出交付。 */
  onAfterRepaint: () => void
  pageSize?: number
  idlePrefetchDelayMs?: number
}

export interface TerminalHistoryLoader {
  /** 全量/首屏快照到达时重置基线并按需安排 1 次空闲预取。 */
  onSnapshotPainted: (snapshot: TerminalSnapshot) => void
  /** 记录首屏快照后收到的实时输出字节，以便前置拼接历史时不丢失新输出。 */
  recordLiveOutput: (data: Uint8Array) => void
  /** xterm 滚动事件入口：接近顶部时触发按页懒加载。 */
  handleScroll: () => void
  /** 手动触发加载下一页（供测试或显式调用）。 */
  loadNextPage: () => Promise<boolean>
  dispose: () => void
}

/**
 * 将更早历史页（旧 -> 新）、首屏快照正文与后续实时输出拼成一段完整可回放字节流。
 * 每页历史均由服务端保证带 `\x1b[0m` 重置前缀且不含末尾换行，页间用 `\r\n` 分隔。
 */
export function composeHistoryReplayBytes(
  olderPages: readonly Uint8Array[],
  baseSnapshotAnsi: Uint8Array,
  liveTailChunks: readonly Uint8Array[]
): Uint8Array {
  const parts: Uint8Array[] = []
  let totalBytes = 0
  const push = (chunk: Uint8Array) => {
    if (chunk.byteLength === 0) return
    parts.push(chunk)
    totalBytes += chunk.byteLength
  }

  for (const page of olderPages) {
    if (page.byteLength === 0) continue
    if (totalBytes > 0) push(CRLF)
    push(page)
  }
  if (baseSnapshotAnsi.byteLength > 0) {
    if (totalBytes > 0) push(CRLF)
    push(baseSnapshotAnsi)
  }
  for (const chunk of liveTailChunks) {
    push(chunk)
  }

  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const part of parts) {
    combined.set(part, offset)
    offset += part.byteLength
  }
  return combined
}

export function createTerminalHistoryLoader(
  options: TerminalHistoryLoaderOptions
): TerminalHistoryLoader {
  const pageSize = options.pageSize ?? DEFAULT_HISTORY_PAGE_SIZE
  const idleDelay = options.idlePrefetchDelayMs ?? IDLE_PREFETCH_DELAY_MS

  let disposed = false
  let loading = false
  let prefetchedForSnapshot = false
  let prefetchTimer: ReturnType<typeof setTimeout> | null = null
  let snapshotEpoch = 0

  // 以下三份缓存均派生自最新快照与后续历史分页/实时流；
  // 失效方：收到新快照（`onSnapshotPainted`）或组件卸载（`dispose`）。
  let baseSnapshotAnsi: Uint8Array = new Uint8Array(0)
  let olderPages: Uint8Array[] = []
  let olderPagesBytes = 0
  let liveTailChunks: Uint8Array[] = []
  let liveTailBytes = 0
  let liveTailOverflowed = false

  const clearPrefetchTimer = () => {
    if (prefetchTimer !== null) {
      clearTimeout(prefetchTimer)
      prefetchTimer = null
    }
  }

  const repaintWithPrependedHistory = async (
    epoch: number
  ): Promise<boolean> => {
    if (disposed || epoch !== snapshotEpoch) return false
    const { term } = options
    if (term.buffer.active.type !== "normal") return false

    const prevViewportY = term.buffer.active.viewportY
    const prevBaseY = term.buffer.active.baseY
    const wasAtBottom = prevViewportY >= prevBaseY
    const payload = composeHistoryReplayBytes(
      olderPages,
      baseSnapshotAnsi,
      liveTailChunks
    )

    options.onBeforeRepaint()
    try {
      await new Promise<void>((resolve) => {
        if (disposed || epoch !== snapshotEpoch) {
          resolve()
          return
        }
        term.reset()
        term.write(payload, () => {
          if (!disposed && epoch === snapshotEpoch) {
            if (wasAtBottom) {
              term.scrollToBottom()
            } else {
              const addedLines = Math.max(
                0,
                term.buffer.active.baseY - prevBaseY
              )
              term.scrollToLine(prevViewportY + addedLines)
            }
          }
          resolve()
        })
      })
    } finally {
      options.onAfterRepaint()
    }
    return true
  }

  const loadNextPage = async (): Promise<boolean> => {
    if (disposed || loading || liveTailOverflowed) return false
    if (olderPagesBytes >= MAX_HISTORY_CACHE_BYTES) return false
    if (options.term.buffer.active.type !== "normal") return false
    if (!options.hasMoreHistory()) return false

    loading = true
    const epoch = snapshotEpoch
    try {
      const page = await options.fetchPage(pageSize)
      if (disposed || epoch !== snapshotEpoch || !page) return false
      if (page.ansi.byteLength === 0 || page.linesReturned === 0) return false
      if (olderPagesBytes + page.ansi.byteLength > MAX_HISTORY_CACHE_BYTES) {
        return false
      }
      // 更早的历史页插在头部，保证 olderPages 始终按时间从旧到新排列。
      olderPages.unshift(page.ansi)
      olderPagesBytes += page.ansi.byteLength
      return await repaintWithPrependedHistory(epoch)
    } catch {
      return false
    } finally {
      loading = false
    }
  }

  return {
    onSnapshotPainted(snapshot: TerminalSnapshot) {
      clearPrefetchTimer()
      snapshotEpoch += 1
      baseSnapshotAnsi = snapshot.ansi
      olderPages = []
      olderPagesBytes = 0
      liveTailChunks = []
      liveTailBytes = 0
      liveTailOverflowed = false
      prefetchedForSnapshot = false

      if (disposed || !options.hasMoreHistory()) return
      const epoch = snapshotEpoch
      prefetchTimer = setTimeout(() => {
        prefetchTimer = null
        if (
          disposed ||
          epoch !== snapshotEpoch ||
          prefetchedForSnapshot ||
          loading
        ) {
          return
        }
        prefetchedForSnapshot = true
        void loadNextPage()
      }, idleDelay)
    },

    recordLiveOutput(data: Uint8Array) {
      if (disposed || liveTailOverflowed || data.byteLength === 0) return
      if (liveTailBytes + data.byteLength > MAX_LIVE_TAIL_BYTES) {
        liveTailChunks = []
        liveTailBytes = 0
        liveTailOverflowed = true
        return
      }
      liveTailChunks.push(data.slice())
      liveTailBytes += data.byteLength
    },

    handleScroll() {
      if (disposed || loading || liveTailOverflowed) return
      const active = options.term.buffer.active
      if (active.type !== "normal") return
      if (active.viewportY > SCROLL_TOP_THRESHOLD_LINES) return
      if (!options.hasMoreHistory()) return
      clearPrefetchTimer()
      prefetchedForSnapshot = true
      void loadNextPage()
    },

    loadNextPage,

    dispose() {
      disposed = true
      clearPrefetchTimer()
      olderPages = []
      olderPagesBytes = 0
      liveTailChunks = []
      liveTailBytes = 0
      baseSnapshotAnsi = new Uint8Array(0)
    },
  }
}
