import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  __resetTerminalWebglForTests,
  createTerminalWebglController,
  type WebglAddonLike,
} from "./terminal-webgl"

function fakeAddon() {
  let lose: (() => void) | null = null
  let removePage: ((canvas: HTMLCanvasElement) => void) | null = null
  const addon = {
    activate: vi.fn(),
    dispose: vi.fn(),
    clearTextureAtlas: vi.fn(),
    onContextLoss: (listener: () => void) => {
      lose = listener
      return { dispose: () => (lose = null) }
    },
    onRemoveTextureAtlasCanvas: (
      listener: (canvas: HTMLCanvasElement) => void
    ) => {
      removePage = listener
      return { dispose: () => (removePage = null) }
    },
    loseContext: () => lose?.(),
    removePage: (canvas: HTMLCanvasElement) => removePage?.(canvas),
  }
  return addon
}

function setup(options: { failLoad?: boolean } = {}) {
  const addons: ReturnType<typeof fakeAddon>[] = []
  const term = {
    loadAddon: vi.fn(() => {
      if (options.failLoad) throw new Error("WebGL2 not supported")
    }),
  }
  const createAddon = () =>
    Promise.resolve(() => {
      const addon = fakeAddon()
      addons.push(addon)
      return addon as unknown as WebglAddonLike
    })
  const controller = createTerminalWebglController(term, { createAddon })
  return { term, addons, controller }
}

const flush = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
  __resetTerminalWebglForTests()
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("createTerminalWebglController", () => {
  it("loads WebGL only while visible and keeps it across hide/show", async () => {
    const { term, addons, controller } = setup()
    controller.setVisible(false)
    await flush()
    expect(term.loadAddon).not.toHaveBeenCalled()

    controller.setVisible(true)
    await flush()
    expect(term.loadAddon).toHaveBeenCalledTimes(1)

    // 切走再回来不重建，避免反复创建上下文
    controller.setVisible(false)
    await vi.advanceTimersByTimeAsync(60_000)
    controller.setVisible(true)
    await flush()
    expect(addons[0].dispose).not.toHaveBeenCalled()
    expect(term.loadAddon).toHaveBeenCalledTimes(1)
  })

  it("comes back on its own once WebGL works again, however often it failed", async () => {
    const options = { failLoad: true }
    const all = Array.from({ length: 4 }, () => setup(options))
    for (const { controller } of all) controller.setVisible(true)
    await flush()
    const tries = () =>
      all.reduce((sum, { term }) => sum + term.loadAddon.mock.calls.length, 0)
    expect(tries()).toBe(4)
    // 每一轮只有一个终端去试，不行其余的就不跟着试
    await vi.advanceTimersByTimeAsync(2000)
    expect(tries()).toBe(5)

    // 等待期间切走切回不会提前重试
    all[0].controller.setVisible(false)
    all[0].controller.setVisible(true)
    await flush()
    expect(tries()).toBe(5)

    // 一直不行时间隔越来越长
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(tries()).toBeLessThan(25)

    // 好了之后同一轮里全部恢复
    options.failLoad = false
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    for (const { addons } of all)
      expect(addons[addons.length - 1].dispose).not.toHaveBeenCalled()
  })

  it("does not retry after dispose", async () => {
    const { term, controller } = setup({ failLoad: true })
    controller.setVisible(true)
    await flush()
    controller.dispose()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(term.loadAddon).toHaveBeenCalledTimes(1)
  })

  it("retries after context loss, pausing when it keeps happening", async () => {
    const { term, addons, controller } = setup()
    controller.setVisible(true)
    await flush()
    for (let i = 0; i < 3; i++) {
      addons[i].loseContext()
      expect(addons[i].dispose).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2000)
    }
    // 短时间内丢了三次：先停一阵
    expect(term.loadAddon).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(term.loadAddon).toHaveBeenCalledTimes(4)
  })

  it("evicts the least recently visible hidden terminal when contexts run out", async () => {
    const all = Array.from({ length: 6 }, () => setup())
    for (const { controller } of all) {
      controller.setVisible(true)
      await flush()
      controller.setVisible(false)
    }
    const next = setup()
    next.controller.setVisible(true)
    await flush()
    expect(all[0].addons[0].dispose).toHaveBeenCalledTimes(1)
    expect(all[1].addons[0].dispose).not.toHaveBeenCalled()
    expect(next.term.loadAddon).toHaveBeenCalledTimes(1)
  })

  it("leaves extra terminals on DOM when every context is visible", async () => {
    for (let i = 0; i < 6; i++) {
      const { controller } = setup()
      controller.setVisible(true)
      await flush()
    }
    const extra = setup()
    extra.controller.setVisible(true)
    await flush()
    expect(extra.term.loadAddon).not.toHaveBeenCalled()
  })

  it("honours the DOM debug switch", async () => {
    localStorage.setItem("berth.terminal.renderer", "dom")
    const { term, controller } = setup()
    controller.setVisible(true)
    await flush()
    expect(term.loadAddon).not.toHaveBeenCalled()
  })

  it("clears every terminal's atlas once per frame on refresh, then releases on dispose", async () => {
    const a = setup()
    const b = setup()
    a.controller.setVisible(true)
    b.controller.setVisible(true)
    await flush()
    // 字体变更时每个终端都会调一次，合并成一轮
    a.controller.refreshAtlas()
    b.controller.refreshAtlas()
    await flush()
    expect(a.addons[0].clearTextureAtlas).toHaveBeenCalledTimes(1)
    expect(b.addons[0].clearTextureAtlas).toHaveBeenCalledTimes(1)
    a.controller.dispose()
    expect(a.addons[0].dispose).toHaveBeenCalledTimes(1)
  })

  it("hands a dropped atlas page back right away instead of waiting for GC", async () => {
    const { addons, controller } = setup()
    controller.setVisible(true)
    await flush()
    const page = document.createElement("canvas")
    page.width = 512
    page.height = 512
    addons[0].removePage(page)
    expect([page.width, page.height]).toEqual([0, 0])
  })

  it("clears every atlas after a suspend-sized timer gap", async () => {
    const { addons, controller } = setup()
    controller.setVisible(true)
    await flush()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(addons[0].clearTextureAtlas).not.toHaveBeenCalled()
    // 模拟休眠：墙钟跳过两分钟
    vi.setSystemTime(Date.now() + 120_000)
    // 计时器回调里排的 0ms 定时器，fake-timers 会推迟 1ms
    await vi.advanceTimersByTimeAsync(15_001)
    expect(addons[0].clearTextureAtlas).toHaveBeenCalledTimes(1)
  })
})
