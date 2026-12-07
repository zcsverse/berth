import type { TerminalSnapshot, TerminalStatus } from "./terminal-stream"

export type TauriTerminalPacket =
  | {
      type: "output"
      sequenceStart: number
      sequenceEnd: number
      data: Uint8Array
    }
  | { type: "resync"; sequence: number }
  | { type: "snapshot"; snapshot: TerminalSnapshot }
  | { type: "resizeAck"; sequence: number; rows: number; cols: number }
  | { type: "invalid" }

export type TauriTerminalPacketInput =
  | ArrayBuffer
  | ArrayBufferView
  | ArrayLike<number>

const PACKET_HEADER_BYTES = 20
const PACKET_MAGIC_0 = 0x54
const PACKET_MAGIC_1 = 0x56
const PACKET_VERSION = 2

const textDecoder = new TextDecoder()

interface WireInlineSnapshotMeta {
  terminalId: string
  backendInstanceId: string
  rows: number
  cols: number
  historyTruncated: boolean
  status: TerminalStatus
  exitCode?: number | null
  exitedAt?: string | null
  lastKnownCwd?: string | null
}

function asUint8Array(packet: TauriTerminalPacketInput): Uint8Array | null {
  if (packet instanceof ArrayBuffer) return new Uint8Array(packet)
  if (ArrayBuffer.isView(packet)) {
    return new Uint8Array(packet.buffer, packet.byteOffset, packet.byteLength)
  }
  if (
    typeof packet === "object" &&
    packet !== null &&
    typeof (packet as ArrayLike<number>).length === "number"
  ) {
    return Uint8Array.from(packet as ArrayLike<number>)
  }
  return null
}

export function decodeTauriTerminalPacket(
  packet: TauriTerminalPacketInput
): TauriTerminalPacket {
  const bytes = asUint8Array(packet)
  if (!bytes || bytes.byteLength < PACKET_HEADER_BYTES) {
    return { type: "invalid" }
  }
  // DataView needs an ArrayBuffer-backed range; copy when the view is a
  // SharedArrayBuffer window or a non-zero offset slice from Channel fetch.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    view.getUint8(0) !== PACKET_MAGIC_0 ||
    view.getUint8(1) !== PACKET_MAGIC_1 ||
    view.getUint8(2) !== PACKET_VERSION
  ) {
    return { type: "invalid" }
  }
  const kind = view.getUint8(3)
  const sequenceStart = Number(view.getBigUint64(4))
  const sequenceEnd = Number(view.getBigUint64(12))
  if (
    !Number.isSafeInteger(sequenceStart) ||
    !Number.isSafeInteger(sequenceEnd) ||
    sequenceEnd < sequenceStart
  ) {
    return { type: "invalid" }
  }
  if (kind === 1) {
    return {
      type: "output",
      sequenceStart,
      sequenceEnd,
      // Copy payload so later buffer reuse by IPC cannot corrupt xterm writes.
      data: bytes.slice(PACKET_HEADER_BYTES),
    }
  }
  if (kind === 2 && sequenceStart === sequenceEnd) {
    return { type: "resync", sequence: sequenceEnd }
  }
  if (kind === 3 && sequenceStart === sequenceEnd) {
    if (bytes.byteLength < PACKET_HEADER_BYTES + 4) {
      return { type: "invalid" }
    }
    const metaLen = view.getUint32(PACKET_HEADER_BYTES)
    const ansiOffset = PACKET_HEADER_BYTES + 4 + metaLen
    if (ansiOffset > bytes.byteLength) {
      return { type: "invalid" }
    }
    try {
      const metaText = textDecoder.decode(
        bytes.subarray(PACKET_HEADER_BYTES + 4, ansiOffset)
      )
      const meta = JSON.parse(metaText) as Partial<WireInlineSnapshotMeta>
      if (
        typeof meta.terminalId !== "string" ||
        typeof meta.backendInstanceId !== "string" ||
        typeof meta.rows !== "number" ||
        typeof meta.cols !== "number" ||
        typeof meta.status !== "string"
      ) {
        return { type: "invalid" }
      }
      return {
        type: "snapshot",
        snapshot: {
          terminalId: meta.terminalId,
          backendInstanceId: meta.backendInstanceId,
          sequence: sequenceEnd,
          rows: meta.rows,
          cols: meta.cols,
          ansi: bytes.slice(ansiOffset),
          historyTruncated: Boolean(meta.historyTruncated),
          status: meta.status,
          exitCode: meta.exitCode ?? null,
          exitedAt: meta.exitedAt ?? null,
          lastKnownCwd: meta.lastKnownCwd ?? null,
        },
      }
    } catch {
      return { type: "invalid" }
    }
  }
  if (kind === 4 && sequenceStart === sequenceEnd) {
    if (bytes.byteLength !== PACKET_HEADER_BYTES + 4) {
      return { type: "invalid" }
    }
    const rows = view.getUint16(PACKET_HEADER_BYTES)
    const cols = view.getUint16(PACKET_HEADER_BYTES + 2)
    return { type: "resizeAck", sequence: sequenceEnd, rows, cols }
  }
  return { type: "invalid" }
}
