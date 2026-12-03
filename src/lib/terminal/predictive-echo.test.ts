import { describe, expect, it, vi } from "vitest"
import { Terminal } from "@xterm/xterm"
import { createPredictiveEcho, type PredictionView } from "./predictive-echo"

function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve))
}

async function setup() {
  vi.useFakeTimers()
  const term = new Terminal({ cols: 20, rows: 3 })
  const views: (PredictionView | null)[] = []
  const echo = createPredictiveEcho(term, (view) => views.push(view))
  const last = () => views.at(-1)
  const flushWrite = async (data: string) => {
    const done = write(term, data)
    await vi.advanceTimersByTimeAsync(10)
    await done
  }
  await flushWrite("$ ")
  return { term, echo, views, last, flushWrite }
}

describe("predictive echo", () => {
  it("stays hidden until an echo proves the line echoes, then predicts ahead", async () => {
    const { echo, views, last, flushWrite } = await setup()

    echo.input("l")
    await vi.advanceTimersByTimeAsync(50)
    expect(views).toHaveLength(0)

    await flushWrite("l")
    echo.input("s")
    await vi.advanceTimersByTimeAsync(50)
    expect(last()).toEqual({ row: 0, col: 3, text: "s" })

    await flushWrite("s")
    expect(last()).toBeNull()
    vi.useRealTimers()
  })

  it("drops the whole prediction when the echo disagrees, and goes tentative again", async () => {
    const { echo, last, views, flushWrite } = await setup()
    echo.input("a")
    await flushWrite("a")
    echo.input("b")
    await vi.advanceTimersByTimeAsync(50)
    expect(last()?.text).toBe("b")

    await flushWrite("X")
    expect(last()).toBeNull()

    const count = views.length
    echo.input("c")
    await vi.advanceTimersByTimeAsync(50)
    expect(views).toHaveLength(count)
    vi.useRealTimers()
  })

  it("never shows keys typed after Enter until they echo (password prompts)", async () => {
    const { echo, views, flushWrite } = await setup()
    echo.input("a")
    await flushWrite("a")
    echo.input("\r")
    await flushWrite("\r\nPassword: ")
    const count = views.length
    echo.input("s")
    echo.input("e")
    await vi.advanceTimersByTimeAsync(500)
    expect(views).toHaveLength(count)
    vi.useRealTimers()
  })

  it("does not predict over text right of the cursor, nor in the alternate screen", async () => {
    const { echo, views, flushWrite } = await setup()
    echo.input("a")
    await flushWrite("a")
    // 光标右侧有字（行中编辑 / 补全建议）：不预测。
    await flushWrite("xyz\x1b[3D")
    echo.input("b")
    await vi.advanceTimersByTimeAsync(50)
    expect(views).toHaveLength(0)

    await flushWrite("\x1b[?1049h")
    echo.input("c")
    await vi.advanceTimersByTimeAsync(50)
    expect(views).toHaveLength(0)
    vi.useRealTimers()
  })
})
