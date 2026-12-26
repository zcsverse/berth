import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createTerminalResizeCoordinator,
  type TerminalGridSize,
} from "./terminal-resize-coordinator"

const grid = (cols: number, rows = 24): TerminalGridSize => ({ cols, rows })

function setup() {
  const state = {
    size: grid(80) as TerminalGridSize | null,
    held: false,
    canReflow: true,
  }
  const resizeLocal = vi.fn<(size: TerminalGridSize) => void>()
  const resizePty = vi.fn(async (size: TerminalGridSize) => size.cols > 0)
  const coordinator = createTerminalResizeCoordinator({
    measure: () => state.size,
    canReflow: () => state.canReflow,
    resizeLocal,
    resizePty,
    isHeld: () => state.held,
  })
  const move = (cols: number) => {
    state.size = grid(cols)
    coordinator.request()
  }
  return { state, resizeLocal, resizePty, coordinator, move }
}

describe("createTerminalResizeCoordinator", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("拖动中画面每一步都重排，程序只在松手时收到一次最终尺寸", async () => {
    const t = setup()
    t.state.held = true
    t.move(90)
    t.move(100)
    expect(t.resizeLocal.mock.calls).toEqual([[grid(90)], [grid(100)]])

    // 按住不动再久也不通知程序。
    await vi.advanceTimersByTimeAsync(1_000)
    t.move(110)
    expect(t.resizePty).not.toHaveBeenCalled()

    t.state.held = false
    t.coordinator.flush()
    expect(t.resizePty.mock.calls).toEqual([[grid(110)]])
    await vi.runAllTimersAsync()
    expect(t.resizePty).toHaveBeenCalledOnce()
  })

  it("拖窗口时停稳才通知程序，画面不等宿主回执", async () => {
    const t = setup()
    t.resizePty.mockReturnValueOnce(new Promise(() => {}))
    t.move(90)
    await vi.advanceTimersByTimeAsync(50)
    t.move(100)
    await vi.advanceTimersByTimeAsync(99)
    expect(t.resizePty).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(t.resizePty.mock.calls).toEqual([[grid(100)]])

    // 上一次还没回执。
    t.move(120)
    expect(t.resizeLocal).toHaveBeenLastCalledWith(grid(120))
    await vi.runAllTimersAsync()
    expect(t.resizePty).toHaveBeenLastCalledWith(grid(120))
    expect(t.coordinator.isPending()).toBe(false)
  })

  it("全屏界面停稳前不动本地网格，拖出去又拖回来不会裁掉内容", async () => {
    const t = setup()
    t.coordinator.flush()
    await vi.runAllTimersAsync()
    t.resizeLocal.mockClear()

    t.state.canReflow = false
    t.move(40)
    t.move(80)
    await vi.runAllTimersAsync()
    expect(t.resizeLocal).not.toHaveBeenCalledWith(grid(40))
    expect(t.resizePty).toHaveBeenCalledOnce()

    t.move(60)
    await vi.runAllTimersAsync()
    expect(t.resizeLocal).toHaveBeenLastCalledWith(grid(60))
    expect(t.resizePty).toHaveBeenLastCalledWith(grid(60))
  })

  it("在途时拖回原尺寸，仍把程序改回来", async () => {
    const t = setup()
    t.coordinator.flush()
    await vi.runAllTimersAsync()
    t.resizePty.mockReturnValueOnce(new Promise(() => {}))
    t.move(100)
    await vi.runAllTimersAsync()
    t.move(80)
    await vi.runAllTimersAsync()
    expect(t.resizePty.mock.calls).toEqual([
      [grid(80)],
      [grid(100)],
      [grid(80)],
    ])
  })

  it("失败后重试并封顶，之后再有请求还能恢复", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const t = setup()
    t.resizePty.mockResolvedValue(false)
    t.coordinator.flush()
    await vi.runAllTimersAsync()
    expect(t.resizePty).toHaveBeenCalledTimes(4)
    expect(t.coordinator.isPending()).toBe(true)

    t.resizePty.mockResolvedValue(true)
    t.coordinator.request()
    await vi.runAllTimersAsync()
    expect(t.resizePty).toHaveBeenCalledTimes(5)
    expect(t.coordinator.isPending()).toBe(false)
  })

  it("量不到尺寸或已销毁时什么都不做", async () => {
    const t = setup()
    t.state.size = null
    t.coordinator.flush()
    expect(t.coordinator.isPending()).toBe(false)
    t.move(90)
    t.coordinator.dispose()
    await vi.runAllTimersAsync()
    expect(t.resizePty).not.toHaveBeenCalled()
  })
})
