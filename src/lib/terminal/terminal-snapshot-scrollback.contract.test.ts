/**
 * Contract for projection snapshots: the backend supplies retained logical
 * history plus the current screen, and the client resets before every paint.
 */
import { afterEach, describe, expect, it } from "vitest"
import { Terminal } from "@xterm/xterm"
import {
  DEFAULT_TERMINAL_SCROLLBACK,
  HIDDEN_TERMINAL_SCROLLBACK,
  MAX_TERMINAL_SCROLLBACK,
  resolveTerminalScrollback,
} from "./terminal-constants"
import { createTerminalWriteAdapter } from "./terminal-write-adapter"

function bufferText(term: Terminal): string {
  const buffer = term.buffer.active
  const lines: string[] = []
  for (let y = 0; y < buffer.length; y++) {
    lines.push(buffer.getLine(y)?.translateToString(true) ?? "")
  }
  return lines.join("\n")
}

function writeSync(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve))
}

async function paintSnapshot(term: Terminal, ansi: string): Promise<void> {
  term.reset()
  const adapter = createTerminalWriteAdapter({
    write: (data, callback) => term.write(data, callback),
  })
  await new Promise<void>((resolve) => adapter.write(ansi, resolve))
  adapter.dispose()
}

describe("terminal projection snapshot painting", () => {
  it("keeps the lightweight frontend default below the history ceiling", () => {
    expect(DEFAULT_TERMINAL_SCROLLBACK).toBe(5_000)
    expect(DEFAULT_TERMINAL_SCROLLBACK).toBeLessThanOrEqual(
      MAX_TERMINAL_SCROLLBACK
    )
    expect(MAX_TERMINAL_SCROLLBACK).toBe(50_000)
  })

  const terminals: Terminal[] = []

  afterEach(() => {
    while (terminals.length > 0) terminals.pop()?.dispose()
  })

  function createTerm(cols = 40, rows = 6): Terminal {
    const term = new Terminal({
      cols,
      rows,
      // This contract deliberately uses the retained-history ceiling so it
      // can exercise CSI 3 J and backend-history replay without conflating
      // xterm's lightweight production default with daemon history.
      scrollback: MAX_TERMINAL_SCROLLBACK,
      allowProposedApi: true,
    })
    terminals.push(term)
    return term
  }

  it("keeps CSI 3 J semantics available to raw xterm", async () => {
    const term = createTerm()
    await writeSync(term, "EARLY_QUESTION\r\n" + "middle\r\n".repeat(20))
    expect(bufferText(term)).toContain("EARLY_QUESTION")

    await writeSync(term, "\x1b[3J")

    expect(term.buffer.active.baseY).toBe(0)
    expect(bufferText(term)).not.toContain("EARLY_QUESTION")
  })

  it("replays backend history after reset without a clear-screen sequence", async () => {
    const term = createTerm()
    const snapshot =
      "\x1b[0m" +
      "EARLY_QUESTION\r\n" +
      "context-line\r\n".repeat(10) +
      "RECENT_ONLY\r\n"

    await paintSnapshot(term, snapshot)

    expect(bufferText(term)).toContain("EARLY_QUESTION")
    expect(bufferText(term)).toContain("RECENT_ONLY")
  })

  it("is idempotent when the same authoritative snapshot is painted twice", async () => {
    const term = createTerm()
    const snapshot = "\x1b[0mEARLY\r\nRECENT\r\n"

    await paintSnapshot(term, snapshot)
    await paintSnapshot(term, snapshot)

    const text = bufferText(term)
    expect(text.match(/EARLY/g)?.length).toBe(1)
    expect(text.match(/RECENT/g)?.length).toBe(1)
  })

  it("caps hidden terminal scrollback and restores capacity when visible again (FR-011)", async () => {
    expect(HIDDEN_TERMINAL_SCROLLBACK).toBe(1_000)
    expect(HIDDEN_TERMINAL_SCROLLBACK).toBeLessThan(DEFAULT_TERMINAL_SCROLLBACK)
    expect(resolveTerminalScrollback(true)).toBe(DEFAULT_TERMINAL_SCROLLBACK)
    expect(resolveTerminalScrollback(false)).toBe(HIDDEN_TERMINAL_SCROLLBACK)
    expect(resolveTerminalScrollback(true, 999_999)).toBe(
      MAX_TERMINAL_SCROLLBACK
    )
    expect(resolveTerminalScrollback(false, 500)).toBe(500)
    expect(resolveTerminalScrollback(true, -10)).toBe(0)

    const term = new Terminal({
      cols: 40,
      rows: 6,
      scrollback: resolveTerminalScrollback(true),
      allowProposedApi: true,
    })
    terminals.push(term)

    // 写入 2,000 行输出（在可见默认 5,000 行容量内完整保留）
    const batch = Array.from({ length: 2_000 }, (_, i) => `line-${i}`).join(
      "\r\n"
    )
    await writeSync(term, batch + "\r\n")
    expect(term.buffer.active.baseY).toBeGreaterThan(1_500)

    // 切到后台隐藏：动态收紧 scrollback，xterm 立即裁剪多余历史缓冲释放内存
    term.options.scrollback = resolveTerminalScrollback(false)
    expect(term.buffer.active.baseY).toBeLessThanOrEqual(
      HIDDEN_TERMINAL_SCROLLBACK
    )

    // 切回可见：恢复 5,000 行上限，后续输出正常累积回滚
    term.options.scrollback = resolveTerminalScrollback(true)
    expect(term.options.scrollback).toBe(DEFAULT_TERMINAL_SCROLLBACK)
    await writeSync(term, "AFTER_WAKE\r\n")
    expect(bufferText(term)).toContain("AFTER_WAKE")
  })
})
