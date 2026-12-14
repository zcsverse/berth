/**
 * 终端流适配器：通过快照 + 统一终端通道原始帧附着到 `berth-terminald`。
 *
 * 附着时先获取序号 N 快照，再通过传输层的终端输出通道接收有序原始帧
 * （Output / Resync / Snapshot / ResizeAck）。
 */

import type { Transport } from "@/lib/transport/types"
import {
  getBaseTransport,
  isTerminalChannelCapable,
  type TerminalChannelPacket,
} from "@/lib/transport"
import { getRemoteBrowserBridge, isRemoteBrowser } from "@/lib/transport/detect"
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
import {
  decodeTauriTerminalPacket,
  type TauriTerminalPacketInput,
} from "./tauri-terminal-packet"

function unwrapTerminalPacketInput(
  packet: TauriTerminalPacketInput | TerminalChannelPacket
): TauriTerminalPacketInput {
  if (
    packet !== null &&
    typeof packet === "object" &&
    "message" in packet &&
    !(packet instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(packet)
  ) {
    return packet.message
  }
  return packet
}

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
}

const MAX_EVENT_BUFFER_BYTES = 2 * 1024 * 1024
const MAX_EVENT_BUFFER_EVENTS = 256
// 新版宿主固定用流内 Snapshot/ResizeAck；旧版设备据此参数启用它们（升级过渡期）。
const SUPPORTED_FRAME_VERSION = 2

export class TauriTerminalStream implements TerminalStream {
  constructor(private transport: Transport) {}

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

    const events = new EventQueue<TerminalStreamEvent>()
    let detached = false
    let operationTail: Promise<unknown> = Promise.resolve()
    // 初始 attach 返回前暂存流上先到达的帧，等快照水位确立后按序回放。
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
          // 快照已覆盖的旧序号事件直接忽略。
          return
        }
        sequence = event.sequence
      }
      events.push(event)
    }

    const channelOwner =
      (isTerminalChannelCapable(transport) ? transport : null) ??
      (() => {
        const base = getBaseTransport()
        return base && isTerminalChannelCapable(base) ? base : null
      })() ??
      getRemoteBrowserBridge()
    if (!channelOwner) {
      throw new Error(
        "TerminalStream requires a transport or remote bridge capable of registering terminal channels"
      )
    }

    const outputChannel = channelOwner.registerTerminalChannel((packet) => {
      if (detached) return
      const decoded = decodeTauriTerminalPacket(
        unwrapTerminalPacketInput(packet)
      )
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

    const unsubExit = await this.transport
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
            exitCode: null,
            exitedAt: new Date().toISOString(),
          })
        }
      )
      // 尽力而为：远端终端的 id 带 `.`，不是合法的事件名；它的退出经输出流的重同步到达。
      .catch(() => () => {})

    let snapshot: TerminalSnapshot
    try {
      const attachArgs: Record<string, unknown> = {
        terminalId: input.terminalId,
        clientId: input.clientId,
        onOutput: outputChannel.ref,
        frameVersion: SUPPORTED_FRAME_VERSION,
      }
      if (input.viewportOnly) attachArgs.viewportOnly = true
      if (typeof input.sinceSeq === "number") {
        attachArgs.sinceSeq = input.sinceSeq
        if (input.sinceBackendInstanceId) {
          attachArgs.sinceBackendInstanceId = input.sinceBackendInstanceId
        }
      }
      const wire = await this.transport.call<WireSnapshot>(
        "terminal_attach_channel",
        attachArgs
      )
      snapshot = snapshotFromWire(wire)
    } catch (err) {
      detached = true
      outputChannel.dispose()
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

    // 远程浏览器不串行等回执：一条 WebSocket 保序，宿主按到达顺序逐个执行带输入序号的
    // 写入与 resize（`remote/mod.rs` 的输入道），每次输入省一次往返。
    const enqueueOperation = isRemoteBrowser()
      ? <T>(operation: () => Promise<T>): Promise<T> => operation()
      : <T>(operation: () => Promise<T>): Promise<T> => {
          const next = operationTail.then(operation, operation)
          operationTail = next.catch(() => {})
          return next
        }
    return {
      snapshot,
      events,
      write: (inputSequence: number, data: Uint8Array): Promise<void> =>
        enqueueOperation<void>(() =>
          callRaw("terminal_write_attached_raw", data, {
            "x-berth-terminal-id": encodeURIComponent(input.terminalId),
            "x-berth-client-id": encodeURIComponent(input.clientId),
            "x-berth-input-sequence": String(inputSequence),
          })
        ),
      resize: (
        inputSequence: number,
        rows: number,
        cols: number
      ): Promise<TerminalSnapshot> =>
        enqueueOperation<TerminalSnapshot>(async () => {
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
        }),
      setVisible: (visible: boolean): void => {
        if (detached) return
        // 尽力而为：上报失败只是少省一点资源，宿主默认按可见发包。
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
        events.close()
        outputChannel.dispose()
        unsubExit()
        try {
          await transport.call("terminal_detach", {
            terminalId: input.terminalId,
            clientId: input.clientId,
          })
        } catch {
          // Best-effort: socket/process may already be gone.
        }
      },
    }
  }
}

export type { TerminalSnapshot }
