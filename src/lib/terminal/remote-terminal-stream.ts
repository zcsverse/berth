/**
 * Electron / 远程专线 TerminalStream：
 * 通过 `berth-desktop-host` 的 `/__berth/term` WebSocket 专线（由 `remote-line.js` 维护）
 * 接收有序原始终端帧，基于传输层统一的终端通道注册接口工作。
 */

import type { Transport } from "@/lib/transport/types"
import {
  getBaseTransport,
  isTerminalChannelCapable,
  type ElectronTransport,
} from "@/lib/transport"
import type {
  TerminalAttachment,
  TerminalHistoryPage,
  TerminalSnapshot,
  TerminalStatus,
  TerminalStream,
  TerminalStreamEvent,
} from "./terminal-stream"
import { decodeBase64, EventQueue, snapshotFromWire } from "./terminal-stream"
import { recordTerminalDroppedBytes } from "./terminal-performance-metrics"
import { decodeTerminalPacket } from "./terminal-packet"

interface WireSnapshot {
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
}

interface WireHistoryPage {
  terminalId: string
  ansiBase64: string
  linesReturned: number
  totalHistoryLines: number
  nextBeforeOffset: number
  hasMore: boolean
}

interface TerminalEventPayload {
  terminal_id?: string
  terminalId?: string
  sequence?: number
  exit_code?: number
}

const MAX_EVENT_BUFFER_BYTES = 2 * 1024 * 1024
const MAX_EVENT_BUFFER_EVENTS = 256
const SUPPORTED_FRAME_VERSION = 2

type TerminalChannelOwner = Pick<ElectronTransport, "registerTerminalChannel">

export class RemoteTerminalStream implements TerminalStream {
  constructor(
    private readonly transport: Transport,
    private readonly channelOwner?: TerminalChannelOwner
  ) {}

  async attach(input: {
    terminalId: string
    clientId: string
    clientLabel: string
    viewportOnly?: boolean
    sinceSeq?: number
    sinceBackendInstanceId?: string
  }): Promise<TerminalAttachment> {
    void input.clientLabel
    const transport = this.transport
    const callRaw = transport.callRaw?.bind(transport)
    if (!callRaw) {
      throw new Error("Raw terminal IPC is unavailable on this transport")
    }

    const owner =
      this.channelOwner ??
      (isTerminalChannelCapable(transport) ? transport : null) ??
      (() => {
        const base = getBaseTransport()
        return base && isTerminalChannelCapable(base) ? base : null
      })()
    if (!owner) {
      throw new Error(
        "RemoteTerminalStream requires a transport capable of registering terminal channels"
      )
    }

    const events = new EventQueue<TerminalStreamEvent>()
    let detached = false
    let sequence: number | null = null
    const pending: TerminalStreamEvent[] = []
    let pendingBytes = 0
    let pendingOverflowed = false

    const queuePending = (event: TerminalStreamEvent): void => {
      const eventBytes =
        event.type === "output"
          ? event.data.byteLength
          : event.type === "snapshot"
            ? event.snapshot.ansi.byteLength
            : 0
      if (pendingOverflowed) {
        recordTerminalDroppedBytes(input.terminalId, "attach", eventBytes)
        return
      }
      if (
        pending.length >= MAX_EVENT_BUFFER_EVENTS ||
        pendingBytes + eventBytes > MAX_EVENT_BUFFER_BYTES
      ) {
        recordTerminalDroppedBytes(
          input.terminalId,
          "attach",
          pendingBytes + eventBytes
        )
        pending.length = 0
        pendingBytes = 0
        pendingOverflowed = true
        return
      }
      pending.push(event)
      pendingBytes += eventBytes
    }

    const pushAfterSnapshot = (event: TerminalStreamEvent): void => {
      if (detached) return
      if (sequence == null) {
        queuePending(event)
        return
      }
      if (event.type === "snapshot") {
        sequence = event.snapshot.sequence
        events.push(event)
        return
      }
      if (event.type === "output" || event.type === "statusChanged") {
        if (event.sequence <= sequence) {
          return
        }
        sequence = event.sequence
      }
      events.push(event)
    }

    const channel = owner.registerTerminalChannel((packet) => {
      if (detached) return
      const decoded = decodeTerminalPacket(packet.message)
      if (decoded.type === "invalid") {
        events.push({
          type: "resyncRequired",
          terminalId: input.terminalId,
          sequence: sequence ?? 0,
        })
        return
      }
      if (decoded.type === "resync") {
        events.push({
          type: "resyncRequired",
          terminalId: input.terminalId,
          sequence: decoded.sequence,
        })
        return
      }
      if (decoded.type === "snapshot") {
        pushAfterSnapshot({
          type: "snapshot",
          snapshot: decoded.snapshot,
        })
        return
      }
      if (decoded.type === "resizeAck") {
        pushAfterSnapshot({
          type: "resizeAck",
          terminalId: input.terminalId,
          sequence: decoded.sequence,
          rows: decoded.rows,
          cols: decoded.cols,
        })
        return
      }
      pushAfterSnapshot({
        type: "output",
        terminalId: input.terminalId,
        sequenceStart: decoded.sequenceStart,
        sequence: decoded.sequenceEnd,
        data: decoded.data,
      })
    })

    const unsubExit = await transport
      .subscribe<TerminalEventPayload>(
        `terminal://exit/${input.terminalId}`,
        (payload) => {
          if (detached) return
          const nextSeq =
            typeof payload.sequence === "number" &&
            Number.isFinite(payload.sequence)
              ? payload.sequence
              : (sequence ?? 0) + 1
          pushAfterSnapshot({
            type: "statusChanged",
            terminalId: input.terminalId,
            sequence: nextSeq,
            status: "exited",
            exitCode: payload.exit_code ?? null,
            exitedAt: new Date().toISOString(),
          })
        }
      )
      .catch(() => () => {})

    let snapshot: TerminalSnapshot
    try {
      const attachArgs: Record<string, unknown> = {
        terminalId: input.terminalId,
        clientId: input.clientId,
        onOutput: channel.ref,
        frameVersion: SUPPORTED_FRAME_VERSION,
      }
      if (input.viewportOnly) attachArgs.viewportOnly = true
      if (typeof input.sinceSeq === "number") {
        attachArgs.sinceSeq = input.sinceSeq
        if (input.sinceBackendInstanceId) {
          attachArgs.sinceBackendInstanceId = input.sinceBackendInstanceId
        }
      }
      const wire = await transport.call<WireSnapshot>(
        "terminal_attach_channel",
        attachArgs
      )
      snapshot = snapshotFromWire(wire)
    } catch (err) {
      detached = true
      channel.dispose()
      unsubExit()
      events.fail(err)
      throw err
    }

    sequence = snapshot.sequence
    if (pendingOverflowed) {
      pending.length = 0
      pendingBytes = 0
      pendingOverflowed = false
      events.push({
        type: "resyncRequired",
        terminalId: input.terminalId,
        sequence: snapshot.sequence,
      })
    } else {
      for (const event of pending) {
        pushAfterSnapshot(event)
      }
    }
    pending.length = 0
    pendingBytes = 0

    // 同终端 in-flight resize 合并：在途或断线重连期间只缓存最新一次 (cols, rows)，
    // 待当前请求返回或连接恢复后再补发唯一一次最终尺寸，消除断网期 PTY resize 风暴。
    let resizeInFlight: Promise<void> | null = null
    let pendingResize: {
      inputSequence: number
      rows: number
      cols: number
      waiters: Array<{
        resolve: (snapshot: TerminalSnapshot) => void
        reject: (error: unknown) => void
      }>
    } | null = null

    const rejectPendingResize = (error: unknown): void => {
      const current = pendingResize
      if (!current) return
      pendingResize = null
      for (const waiter of current.waiters) waiter.reject(error)
    }

    const sendResize = async (
      inputSequence: number,
      rows: number,
      cols: number
    ): Promise<TerminalSnapshot> => {
      const wire = await transport.call<WireSnapshot>(
        "terminal_resize_attached",
        {
          terminalId: input.terminalId,
          clientId: input.clientId,
          inputSequence,
          rows,
          cols,
        }
      )
      return snapshotFromWire(wire)
    }

    const drainPendingResize = (): void => {
      if (detached || resizeInFlight || !pendingResize) return
      const next = pendingResize
      pendingResize = null
      resizeInFlight = sendResize(next.inputSequence, next.rows, next.cols)
        .then(
          (snap) => {
            for (const waiter of next.waiters) waiter.resolve(snap)
          },
          (err) => {
            for (const waiter of next.waiters) waiter.reject(err)
          }
        )
        .finally(() => {
          resizeInFlight = null
          drainPendingResize()
        })
    }

    return {
      snapshot,
      events,
      write: (inputSequence: number, data: Uint8Array): Promise<void> =>
        callRaw("terminal_write_attached_raw", data, {
          "x-berth-terminal-id": encodeURIComponent(input.terminalId),
          "x-berth-client-id": encodeURIComponent(input.clientId),
          "x-berth-input-sequence": String(inputSequence),
        }),
      resize: (
        inputSequence: number,
        rows: number,
        cols: number
      ): Promise<TerminalSnapshot> => {
        if (detached) {
          return Promise.reject(new Error("Terminal stream is detached"))
        }
        if (!resizeInFlight && !pendingResize) {
          const req = sendResize(inputSequence, rows, cols)
          resizeInFlight = req
            .then(
              () => {},
              () => {}
            )
            .finally(() => {
              resizeInFlight = null
              drainPendingResize()
            })
          return req
        }
        if (!pendingResize) {
          pendingResize = {
            inputSequence,
            rows,
            cols,
            waiters: [],
          }
        } else {
          pendingResize.inputSequence = inputSequence
          pendingResize.rows = rows
          pendingResize.cols = cols
        }
        return new Promise<TerminalSnapshot>((resolve, reject) => {
          pendingResize!.waiters.push({ resolve, reject })
        })
      },
      setVisible: (visible: boolean): void => {
        if (detached) return
        void transport
          .call("terminal_set_attached_visible", {
            terminalId: input.terminalId,
            clientId: input.clientId,
            visible,
          })
          .catch(() => {})
      },
      captureHistory: async (
        beforeOffset: number,
        limit = 500
      ): Promise<TerminalHistoryPage> => {
        const wire = await transport.call<WireHistoryPage>(
          "terminal_capture_history",
          {
            terminalId: input.terminalId,
            beforeOffset,
            limit,
          }
        )
        return {
          terminalId: wire.terminalId,
          ansi: decodeBase64(wire.ansiBase64),
          linesReturned: wire.linesReturned,
          totalHistoryLines: wire.totalHistoryLines,
          nextBeforeOffset: wire.nextBeforeOffset,
          hasMore: wire.hasMore,
        }
      },
      detach: async (): Promise<void> => {
        if (detached) return
        detached = true
        rejectPendingResize(new Error("Terminal stream is detached"))
        events.close()
        channel.dispose()
        unsubExit()
        try {
          await transport.call("terminal_detach", {
            terminalId: input.terminalId,
            clientId: input.clientId,
          })
        } catch {
          // 尽力而为：宿主或连接可能已关闭。
        }
      },
    }
  }
}
