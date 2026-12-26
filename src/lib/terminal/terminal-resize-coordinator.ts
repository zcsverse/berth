export interface TerminalGridSize {
  cols: number
  rows: number
}

export interface TerminalResizeCoordinator {
  /** 尺寸可能变了：画面当场重排，停稳后再通知程序。 */
  request: () => void
  /** 尺寸已定（松开分栏、侧栏动画结束）：立即通知程序。 */
  flush: () => void
  /** 最新尺寸还没得到宿主确认；此时画上的快照可能是旧网格，画完要再 request 一次。 */
  isPending: () => boolean
  dispose: () => void
}

/** 尺寸停多久算停稳。 */
const SETTLE_MS = 100
const RETRY_MS = 500
const MAX_RETRIES = 3

function sameGrid(a: TerminalGridSize | null, b: TerminalGridSize): boolean {
  return a !== null && a.cols === b.cols && a.rows === b.rows
}

/**
 * 所有尺寸变化（拖分栏、拖窗口、侧栏动画、字号）共用的一条路：本地网格立即跟上，
 * 程序只收停稳后的尺寸，避免反复 SIGWINCH 整屏重画。
 * 在途请求的合并由 terminal-runtime-store 负责，这里不等回执。
 */
export function createTerminalResizeCoordinator(options: {
  measure: () => TerminalGridSize | null
  /** 当前屏幕能否无损重排。全屏界面不折行，缩窄即裁掉内容，要等停稳后与程序一起改。 */
  canReflow: () => boolean
  resizeLocal: (size: TerminalGridSize) => void
  /** 返回宿主是否已应用。 */
  resizePty: (size: TerminalGridSize) => Promise<boolean>
  /** 拖动或动画进行中：停顿也不通知程序，等 flush。 */
  isHeld: () => boolean
}): TerminalResizeCoordinator {
  let disposed = false
  let target: TerminalGridSize | null = null
  let sent: TerminalGridSize | null = null
  let confirmed: TerminalGridSize | null = null
  let retries = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  const arm = (delay: number): void => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => void settle(), delay)
  }

  const settle = async (): Promise<void> => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    if (disposed || !target || options.isHeld()) return
    options.resizeLocal(target)
    if (sameGrid(sent, target)) return
    const size = target
    sent = size
    confirmed = null
    const applied = await options.resizePty(size).catch((error) => {
      console.error("[TerminalResizeCoordinator] resize failed", error)
      return false
    })
    // 期间已发出更新的尺寸，以那一次的结果为准。
    if (disposed || sent !== size) return
    if (applied) {
      confirmed = size
      retries = 0
      return
    }
    // 本地已改而程序没改，两边行数不一致（TUI 只画半屏），要重试；已退出等持续失败的情况封顶。
    sent = null
    if (retries < MAX_RETRIES) {
      retries += 1
      arm(RETRY_MS)
    } else {
      console.warn(
        `[TerminalResizeCoordinator] PTY resize to ${size.cols}x${size.rows} gave up`
      )
    }
  }

  const request = (): void => {
    if (disposed) return
    const size = options.measure()
    if (!size) return
    target = size
    if (options.canReflow()) options.resizeLocal(size)
    arm(SETTLE_MS)
  }

  return {
    request,
    flush() {
      request()
      void settle()
    },
    isPending: () => target !== null && !sameGrid(confirmed, target),
    dispose() {
      disposed = true
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
  }
}
