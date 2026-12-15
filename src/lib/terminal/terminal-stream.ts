/**
 * Runtime-neutral TerminalStream contract for personal console terminals.
 *
 * The only production adapter is `RemoteTerminalStream` (host `/__berth/term`
 * line, shared by local Electron and remote browser). Domain types use
 * Uint8Array for PTY bytes; base64 is confined to wire snapshot fields.
 */

export type TerminalStatus = "running" | "exited" | "failed"

export interface TerminalSnapshot {
  terminalId: string
  backendInstanceId: string
  sequence: number
  rows: number
  cols: number
  /** Raw ANSI reconstruction bytes (already decoded from wire base64). */
  ansi: Uint8Array
  /**
   * Wire-level honesty flag from the backend snapshot.
   *
   * - `false` on attach/resync: payload includes RMUX-retained history (subject
   *   to daemon history-limit, not a Berth byte-budget trim).
   * - `true` on ordinary resize acknowledgements: payload is visible-window
   *   only and must never be painted as authoritative retained history.
   *
   * This is NOT "Berth truncated scrollback for transport budget".
   */
  historyTruncated: boolean
  status: TerminalStatus
  exitCode: number | null
  exitedAt: string | null
  lastKnownCwd: string | null
  /** 服务端当前保留的总历史行数（不含可见视口）；老版本宿主不返回。 */
  historyTotalLines?: number | null
  /** 本次快照已包含的历史行数；小于 `historyTotalLines` 时可向上滚动按页懒加载。 */
  historyIncludedLines?: number | null
  /** 命中 `sinceSeq` 断点续传时由服务端回传该水位；此时 `ansi` 为空，仅回放增量字节流。 */
  resumedFromSeq?: number | null
}

/** 历史 scrollback 按页查询结果（`terminal_capture_history`）。 */
export interface TerminalHistoryPage {
  terminalId: string
  ansi: Uint8Array
  linesReturned: number
  totalHistoryLines: number
  nextBeforeOffset: number
  hasMore: boolean
}

export type TerminalStreamEvent =
  | {
      type: "output"
      terminalId: string
      sequenceStart?: number
      sequence: number
      data: Uint8Array
    }
  | {
      type: "statusChanged"
      terminalId: string
      sequence: number
      status: TerminalStatus
      exitCode: number | null
      exitedAt: string | null
    }
  | {
      type: "historyTruncated"
      terminalId: string
      sequence: number
    }
  | {
      type: "removed"
      terminalId: string
      sequence?: number
    }
  | {
      type: "resyncRequired"
      terminalId: string
      sequence: number
    }
  | {
      type: "snapshot"
      snapshot: TerminalSnapshot
    }
  | {
      type: "resizeAck"
      terminalId: string
      sequence: number
      rows: number
      cols: number
    }
  | {
      type: "connectionState"
      state: "connected" | "disconnected"
    }

export interface TerminalAttachment {
  snapshot: TerminalSnapshot
  events: AsyncIterable<TerminalStreamEvent>
  write(inputSequence: number, data: Uint8Array): Promise<void>
  resize(
    inputSequence: number,
    rows: number,
    cols: number
  ): Promise<TerminalSnapshot>
  outputApplied?(sequence: number): void
  /** 告诉宿主这个终端是否在显示：隐藏时宿主放慢发包，转为可见立即补发。 */
  setVisible?(visible: boolean): void
  /** 首屏优先附着后，向上滚动按页拉取更早的历史 scrollback。 */
  captureHistory?(
    beforeOffset: number,
    limit?: number
  ): Promise<TerminalHistoryPage>
  detach(): Promise<void>
}

export interface TerminalStream {
  attach(input: {
    terminalId: string
    clientId: string
    clientLabel: string
    /** 首屏优先模式：仅下发可见视口与少量上下文，历史按需分页加载。 */
    viewportOnly?: boolean
    /** 断线/切回时客户端已应用的最后序号，命中输出环时走增量续传。 */
    sinceSeq?: number
    /** 上次附着的宿主实例 id，用于校验未发生重启。 */
    sinceBackendInstanceId?: string
  }): Promise<TerminalAttachment>
}

/** Decode standard base64 into bytes. Empty / invalid → empty buffer. */
export function decodeBase64(b64: string | null | undefined): Uint8Array {
  if (!b64) return new Uint8Array()
  try {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return new Uint8Array()
  }
}

/** Encode bytes to standard base64 for wire boundaries. */
export function encodeBase64(data: Uint8Array): string {
  if (data.length === 0) return ""
  let binary = ""
  const chunk = 0x8000
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/**
 * Normalize a camelCase wire snapshot (ansiBase64) into the domain
 * TerminalSnapshot with decoded ANSI bytes.
 */
export function snapshotFromWire(raw: {
  terminalId: string
  backendInstanceId: string
  sequence: number
  rows: number
  cols: number
  ansiBase64: string
  historyTruncated: boolean
  status: TerminalStatus
  exitCode?: number | null
  exitedAt?: string | null
  lastKnownCwd?: string | null
  historyTotalLines?: number | null
  historyIncludedLines?: number | null
  resumedFromSeq?: number | null
}): TerminalSnapshot {
  return {
    terminalId: raw.terminalId,
    backendInstanceId: raw.backendInstanceId,
    sequence: raw.sequence,
    rows: raw.rows,
    cols: raw.cols,
    ansi: decodeBase64(raw.ansiBase64),
    historyTruncated: raw.historyTruncated,
    status: raw.status,
    exitCode: raw.exitCode ?? null,
    exitedAt: raw.exitedAt ?? null,
    lastKnownCwd: raw.lastKnownCwd ?? null,
    ...(raw.historyTotalLines != null
      ? { historyTotalLines: raw.historyTotalLines }
      : {}),
    ...(raw.historyIncludedLines != null
      ? { historyIncludedLines: raw.historyIncludedLines }
      : {}),
    ...(raw.resumedFromSeq != null
      ? { resumedFromSeq: raw.resumedFromSeq }
      : {}),
  }
}

/** Push-based AsyncIterable used by both adapters. */
export class EventQueue<T> implements AsyncIterable<T> {
  private queue: T[] = []
  private waiters: Array<{
    resolve: (value: IteratorResult<T>) => void
    reject: (err: unknown) => void
  }> = []
  private closed = false
  private error: unknown = null

  push(item: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter.resolve({ value: item, done: false })
      return
    }
    this.queue.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.resolve({ value: undefined as unknown as T, done: true })
    }
  }

  fail(err: unknown): void {
    if (this.closed) return
    this.error = err
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.reject(err)
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.queue.length > 0) {
          return Promise.resolve({
            value: this.queue.shift() as T,
            done: false,
          })
        }
        if (this.error) return Promise.reject(this.error)
        if (this.closed) {
          return Promise.resolve({
            value: undefined as unknown as T,
            done: true,
          })
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject })
        })
      },
    }
  }
}
