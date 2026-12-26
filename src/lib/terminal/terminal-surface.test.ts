import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Terminal } from "@xterm/xterm"
import {
  bindMobileKeyboardPan,
  bindTerminalImeWorkarounds,
  bindTouchTapFocus,
  clearImeTextareaAfterCommit,
  followBottomOnHistoryReset,
  keyboardPanOffset,
  sendDeferredKeyCode229Inserts,
  skipUnchangedXtermStyleWrites,
  waitForTerminalFont,
} from "./terminal-surface"

describe("waitForTerminalFont", () => {
  it("returns immediately when the font is already available", async () => {
    const fonts = {
      check: vi.fn(() => true),
      ready: new Promise<never>(() => {}),
    }

    await expect(
      waitForTerminalFont("JetBrains Mono", { fonts, timeoutMs: 1 })
    ).resolves.toBe("ready")
  })

  it("uses the timeout fallback when font readiness stalls", async () => {
    vi.useFakeTimers()
    const fonts = {
      check: vi.fn(() => false),
      ready: new Promise<never>(() => {}),
    }
    const result = waitForTerminalFont("Missing Font", {
      fonts,
      timeoutMs: 10,
    })

    await vi.advanceTimersByTimeAsync(10)
    await expect(result).resolves.toBe("timeout")
    vi.useRealTimers()
  })
})

describe("skipUnchangedXtermStyleWrites", () => {
  it("keeps the stylesheet when xterm rewrites identical CSS", () => {
    const host = document.createElement("div")
    host.innerHTML = '<div class="xterm-screen"><style>.a{}</style></div>'
    const style = host.querySelector("style") as HTMLStyleElement
    skipUnchangedXtermStyleWrites(host)
    const node = style.firstChild

    style.textContent = ".a{}"
    expect(style.firstChild).toBe(node)

    style.textContent = ".b{}"
    expect(style.textContent).toBe(".b{}")
    expect(style.firstChild).not.toBe(node)
  })
})

describe("followBottomOnHistoryReset", () => {
  const write = (term: Terminal, data: string) =>
    new Promise<void>((resolve) => term.write(data, resolve))
  // pi 改尺寸时的整屏重绘：清屏、回原点、清 scrollback，再整段重放
  const piFullRedraw = `\x1b[2J\x1b[H\x1b[3J${Array.from(
    { length: 30 },
    (_, i) => `redraw ${i}`
  ).join("\r\n")}`

  async function scrolledUpTerm(): Promise<Terminal> {
    const term = new Terminal({ cols: 40, rows: 6, scrollback: 1000 })
    await write(
      term,
      Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\r\n")
    )
    term.scrollLines(-50)
    return term
  }

  // 上游基线：ED3 后回底部 xterm 6.1 自己做；退出全屏程序仍停在旧位置，靠 followBottomOnHistoryReset
  it("xterm itself follows the bottom after ED3 but not after leaving the alternate screen", async () => {
    const term = await scrolledUpTerm()
    await write(term, piFullRedraw)
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY)
    term.dispose()

    const tui = await scrolledUpTerm()
    await write(tui, "\x1b[?1049hvim\x1b[?1049l\r\n$ ")
    expect(tui.buffer.active.viewportY).toBeLessThan(tui.buffer.active.baseY)
    tui.dispose()
  })

  it("returns to following the bottom once the scrollback is cleared", async () => {
    const term = await scrolledUpTerm()
    const follow = followBottomOnHistoryReset(term)
    await write(term, piFullRedraw)
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY)
    // 之后的输出继续跟底部
    await write(term, "\r\nmore\r\nmore")
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY)
    follow.dispose()
    term.dispose()
  })

  it("returns to the bottom when a full-screen program exits", async () => {
    const term = await scrolledUpTerm()
    const follow = followBottomOnHistoryReset(term)
    await write(term, "\x1b[?1049hvim\x1b[?1049l\r\n$ ")
    expect(term.buffer.active.type).toBe("normal")
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY)
    follow.dispose()
    term.dispose()
  })

  it("keeps a scrolled-up viewport for ordinary clears (ED2)", async () => {
    const term = await scrolledUpTerm()
    const follow = followBottomOnHistoryReset(term)
    const before = term.buffer.active.viewportY
    await write(term, "\x1b[2J")
    expect(term.buffer.active.viewportY).toBe(before)
    follow.dispose()
    term.dispose()
  })
})

describe("keyboardPanOffset", () => {
  const base = { fullHeight: 600, visibleHeight: 300, rows: 30 }

  it("shows the bottom when the cursor sits low (TUI input box)", () => {
    expect(keyboardPanOffset({ ...base, cursorY: 28 })).toBe(300)
  })

  it("keeps a high cursor row visible", () => {
    expect(keyboardPanOffset({ ...base, cursorY: 5 })).toBe(100)
  })

  it("does not move when nothing is covered", () => {
    expect(
      keyboardPanOffset({ ...base, visibleHeight: 600, cursorY: 28 })
    ).toBe(0)
  })
})

describe("bindMobileKeyboardPan", () => {
  let resize: () => void = () => {}
  let keyboardHeight = 0

  function setup(enabled = true) {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback
        }
        observe() {}
        disconnect() {}
      }
    )
    vi.stubGlobal("visualViewport", {
      get height() {
        return window.innerHeight - keyboardHeight
      },
    })
    const frame = document.createElement("div")
    const host = document.createElement("div")
    frame.appendChild(host)
    let size = { width: 390, height: 600 }
    Object.defineProperty(frame, "clientWidth", { get: () => size.width })
    Object.defineProperty(frame, "clientHeight", { get: () => size.height })
    const term = {
      rows: 30,
      buffer: { active: { cursorY: 28 } },
      onCursorMove: () => ({ dispose() {} }),
    } as unknown as Parameters<typeof bindMobileKeyboardPan>[0]["term"]
    const pan = bindMobileKeyboardPan({
      host,
      frame,
      term,
      isEnabled: () => enabled,
    })
    const setFrame = (next: { width: number; height: number }) => {
      size = next
      resize()
    }
    setFrame(size)
    return { host, setFrame, pan }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    keyboardHeight = 0
  })

  it("pins the height and pans up while the keyboard is open", () => {
    const { host, setFrame, pan } = setup()
    keyboardHeight = 300
    setFrame({ width: 390, height: 300 })
    expect(host.style.height).toBe("600px")
    expect(host.style.transform).toBe("translateY(-300px)")

    keyboardHeight = 0
    setFrame({ width: 390, height: 600 })
    expect(host.style.height).toBe("")
    expect(host.style.transform).toBe("")
    pan.dispose()
  })

  it("resizes normally when the width changes (rotation)", () => {
    const { host, setFrame, pan } = setup()
    keyboardHeight = 300
    setFrame({ width: 844, height: 200 })
    expect(host.style.height).toBe("")
    pan.dispose()
  })

  it("resizes normally for shrinks without a keyboard (extra-keys row)", () => {
    const { host, setFrame, pan } = setup()
    setFrame({ width: 390, height: 556 })
    expect(host.style.height).toBe("")
    pan.dispose()
  })

  it("does nothing off mobile", () => {
    const { host, setFrame, pan } = setup(false)
    keyboardHeight = 300
    setFrame({ width: 390, height: 300 })
    expect(host.style.height).toBe("")
    pan.dispose()
  })

  it("uses injected isSoftKeyboardOpen and bottomInsetPx when innerHeight shrinks with the keyboard", () => {
    let resize = () => {}
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback
        }
        observe() {}
        disconnect() {}
      }
    )
    // 模拟 Android 浏览器同时缩 innerHeight 与 visualViewport.height（差值为 0）
    vi.stubGlobal("visualViewport", { height: window.innerHeight })
    const frame = document.createElement("div")
    const host = document.createElement("div")
    frame.appendChild(host)
    let size = { width: 390, height: 600 }
    Object.defineProperty(frame, "clientWidth", { get: () => size.width })
    Object.defineProperty(frame, "clientHeight", { get: () => size.height })
    const term = {
      rows: 30,
      buffer: { active: { cursorY: 29 } },
      onCursorMove: () => ({ dispose() {} }),
    } as unknown as Parameters<typeof bindMobileKeyboardPan>[0]["term"]
    let keyboardOpen = false
    const pan = bindMobileKeyboardPan({
      host,
      frame,
      term,
      isEnabled: () => true,
      isSoftKeyboardOpen: () => keyboardOpen,
      bottomInsetPx: () => (keyboardOpen ? 36 : 0),
    })
    resize()
    expect(pan.isPinned()).toBe(false)

    keyboardOpen = true
    size = { width: 390, height: 300 }
    resize()
    expect(pan.isPinned()).toBe(true)
    expect(host.style.height).toBe("600px")
    // overflow = 600 - (300 - 36) = 336，cursorY=29 * 20 = 580，被夹在 336
    expect(host.style.transform).toBe("translateY(-336px)")

    keyboardOpen = false
    size = { width: 390, height: 600 }
    resize()
    expect(pan.isPinned()).toBe(false)
    expect(host.style.height).toBe("")
    pan.dispose()
  })

  it("does not record a half-screen height as full height when mounted while the keyboard is open", () => {
    let resize = () => {}
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback
        }
        observe() {}
        disconnect() {}
      }
    )
    const frame = document.createElement("div")
    const host = document.createElement("div")
    frame.appendChild(host)
    let size = { width: 390, height: 300 }
    Object.defineProperty(frame, "clientWidth", { get: () => size.width })
    Object.defineProperty(frame, "clientHeight", { get: () => size.height })
    const term = {
      rows: 30,
      buffer: { active: { cursorY: 28 } },
      onCursorMove: () => ({ dispose() {} }),
    } as unknown as Parameters<typeof bindMobileKeyboardPan>[0]["term"]
    let keyboardOpen = true
    const pan = bindMobileKeyboardPan({
      host,
      frame,
      term,
      isEnabled: () => true,
      isSoftKeyboardOpen: () => keyboardOpen,
    })

    // 首次测量时键盘正开着：不把 300px 当满高，也不强行钉高
    resize()
    expect(pan.isPinned()).toBe(false)
    expect(host.style.height).toBe("")

    // 键盘收起恢复满屏 600px 后记录真正满高，下次再弹键盘正常钉高 600px
    keyboardOpen = false
    size = { width: 390, height: 600 }
    resize()
    keyboardOpen = true
    size = { width: 390, height: 300 }
    resize()
    expect(pan.isPinned()).toBe(true)
    expect(host.style.height).toBe("600px")
    pan.dispose()
  })
})

describe("sendDeferredKeyCode229Inserts", () => {
  function setup() {
    const element = document.createElement("div")
    const textarea = document.createElement("textarea")
    element.appendChild(textarea)
    document.body.appendChild(element)
    const input = vi.fn()
    // 模拟 xterm 挂在 textarea 上的监听：被拦下就收不到
    const xterm = vi.fn()
    for (const type of ["keydown", "input"])
      textarea.addEventListener(type, (event) => xterm(event.type))
    const fix = sendDeferredKeyCode229Inserts({ element, input })
    const key = (
      type: string,
      keyCode: number,
      k: string,
      isComposing = false
    ) =>
      textarea.dispatchEvent(
        new KeyboardEvent(type, { keyCode, key: k, isComposing, bubbles: true })
      )
    const type = (inputType: string, data: string, isComposing = false) =>
      textarea.dispatchEvent(
        new InputEvent("input", { inputType, data, isComposing, bubbles: true })
      )
    const done = () => {
      fix.dispose()
      element.remove()
    }
    return { input, xterm, key, type, done }
  }

  it("sends a directly tapped iOS symbol exactly once (keydown 229 + insertText)", () => {
    const t = setup()
    t.key("keydown", 229, "/")
    t.type("insertText", "/")
    t.key("keyup", 191, "/")
    expect(t.input.mock.calls).toEqual([["/"]])
    expect(t.xterm).not.toHaveBeenCalled()
    t.done()
  })

  it("leaves IME composition to xterm (pinyin, long-press symbols)", () => {
    const t = setup()
    t.key("keydown", 229, "l")
    t.type("insertCompositionText", "l", true)
    t.type("insertFromComposition", "了", true)
    expect(t.input).not.toHaveBeenCalled()
    expect(t.xterm).toHaveBeenCalledWith("input")
    t.done()
  })

  it("leaves insertText without a 229 keydown to xterm", () => {
    const t = setup()
    t.type("insertText", "～")
    t.key("keydown", 65, "a")
    t.type("insertText", "a")
    expect(t.input).not.toHaveBeenCalled()
    expect(t.xterm.mock.calls).toEqual([["input"], ["keydown"], ["input"]])
    t.done()
  })

  it("leaves Android's Unidentified 229 keys to xterm's textarea diff", () => {
    const t = setup()
    t.key("keydown", 229, "Unidentified")
    t.type("deleteContentBackward", "")
    expect(t.input).not.toHaveBeenCalled()
    expect(t.xterm.mock.calls).toEqual([["keydown"], ["input"]])
    t.done()
  })
})

describe("clearImeTextareaAfterCommit", () => {
  afterEach(() => vi.useRealTimers())

  function setup() {
    vi.useFakeTimers()
    const textarea = document.createElement("textarea")
    document.body.appendChild(textarea)
    const clear = clearImeTextareaAfterCommit({ textarea })
    const fire = (type: string) => textarea.dispatchEvent(new Event(type))
    return { textarea, clear, fire }
  }

  it("clears the accumulated value after xterm has read the commit", () => {
    const { textarea, clear, fire } = setup()
    textarea.value = "那就好不是吧"
    fire("compositionend")
    // xterm 在 compositionend 后 setTimeout(0) 读值：那一拍还在
    vi.advanceTimersByTime(0)
    expect(textarea.value).toBe("那就好不是吧")
    vi.advanceTimersByTime(50)
    expect(textarea.value).toBe("")
    clear.dispose()
  })

  it("skips the clear when a key or a new composition follows at once", () => {
    const { textarea, clear, fire } = setup()
    textarea.value = "你好"
    fire("compositionend")
    fire("keydown")
    vi.advanceTimersByTime(100)
    expect(textarea.value).toBe("你好")
    fire("compositionend")
    fire("compositionstart")
    vi.advanceTimersByTime(100)
    expect(textarea.value).toBe("你好")
    clear.dispose()
  })
})

describe("bindTerminalImeWorkarounds (real xterm)", () => {
  const MAC_CHROMIUM = { isLinux: false, isWebKit: false, isTouch: false }
  const WIN_CHROMIUM = { isLinux: false, isWebKit: false, isTouch: true }
  const LINUX_CHROMIUM = { isLinux: true, isWebKit: false, isTouch: false }
  const LINUX_WEBKIT = { isLinux: true, isWebKit: true, isTouch: false }
  const IOS = { isLinux: false, isWebKit: true, isTouch: true }

  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function mount(env: Parameters<typeof bindTerminalImeWorkarounds>[1]) {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
    }))
    // jsdom 没有 canvas；xterm 6.1 的 DOM 渲染器用 2D 上下文量字宽，给个最小桩
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (text: string) => ({ width: text.length * 8 }),
    } as unknown as CanvasRenderingContext2D)
    const host = document.createElement("div")
    document.body.appendChild(host)
    const term = new Terminal()
    term.open(host)
    const sent: string[] = []
    term.onData((data) => sent.push(data))
    const textarea = term.textarea!
    // textarea 上能收到哪些事件（被宿主捕获阶段拦下就收不到）
    const reached: string[] = []
    for (const type of ["keydown", "compositionstart", "compositionend"])
      textarea.addEventListener(type, (event) =>
        reached.push(`${type}:${(event as KeyboardEvent).key ?? ""}`)
      )
    const ime = bindTerminalImeWorkarounds(term, env)
    cleanups.push(() => {
      ime.dispose()
      term.dispose()
      host.remove()
    })
    const key = (type: string, keyCode: number, k: string) =>
      textarea.dispatchEvent(
        new KeyboardEvent(type, { keyCode, key: k, bubbles: true })
      )
    // 浏览器先改 textarea 值再派发 input
    const input = (inputType: string, data: string, isComposing = false) => {
      textarea.value += data
      textarea.dispatchEvent(
        new InputEvent("input", {
          inputType,
          data,
          isComposing,
          bubbles: true,
          composed: true,
        })
      )
    }
    const composition = (type: string, data = "") =>
      textarea.dispatchEvent(
        new CompositionEvent(type, { data, bubbles: true })
      )
    return { sent, textarea, reached, key, input, composition }
  }

  const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

  it.each([
    ["macOS", MAC_CHROMIUM],
    ["Windows", WIN_CHROMIUM],
    ["Linux", LINUX_CHROMIUM],
  ])(
    "leaves %s Chromium to xterm: 229 keydown and composition reach it, textarea is not cleared",
    async (_name, env) => {
      const t = mount(env)
      // macOS 拼音每个新词首字母：keydown 229 / 不在组合中 / 单字符 key
      t.key("keydown", 229, "n")
      t.composition("compositionstart")
      t.input("insertCompositionText", "你", true)
      t.composition("compositionend", "你")
      await tick(60)
      expect(t.reached).toEqual([
        "keydown:n",
        "compositionstart:",
        "compositionend:",
      ])
      expect(t.sent.join("")).toBe("你")
      expect(t.textarea.value).toBe("你")
    }
  )

  it("mounts only the Linux workaround on Linux WebKit", async () => {
    const t = mount(LINUX_WEBKIT)
    t.key("keydown", 229, "n")
    t.composition("compositionstart")
    t.input("insertFromComposition", "你")
    t.composition("compositionend", "你")
    await tick(60)
    expect(t.reached).toEqual([])
    expect(t.sent).toEqual(["你"])
    // iOS 的清空补丁没挂
    expect(t.textarea.value).toBe("你")
  })

  it("mounts both iOS workarounds on WebKit with touch", async () => {
    const t = mount(IOS)
    t.key("keydown", 229, "/")
    t.input("insertText", "/")
    t.key("keyup", 191, "/")
    t.composition("compositionstart")
    t.input("insertCompositionText", "你", true)
    t.composition("compositionend", "你")
    await tick(60)
    // 229 被拦下，组合事件交给 xterm
    expect(t.reached).toEqual(["compositionstart:", "compositionend:"])
    expect(t.sent.join("")).toBe("/你")
    expect(t.textarea.value).toBe("")
  })

  it("iOS: key rollover does not drop the 229 symbol", async () => {
    const t = mount(IOS)
    t.key("keydown", 65, "a")
    t.key("keydown", 229, "，")
    t.key("keyup", 65, "a")
    t.key("keydown", 66, "b")
    t.input("insertText", "，")
    t.key("keyup", 66, "b")
    t.key("keyup", 188, "，")
    await tick()
    expect(t.sent.join("")).toBe("ab，")
  })

  it("iOS: a non-insertText input after the 229 keydown is sent exactly once", async () => {
    const t = mount(IOS)
    t.key("keydown", 229, "。")
    t.input("insertFromComposition", "。")
    t.key("keyup", 190, "。")
    await tick()
    expect(t.sent).toEqual(["。"])
  })

  it("iOS: a 229 keydown right after compositionend cancels the textarea clear", async () => {
    const t = mount(IOS)
    t.composition("compositionstart")
    t.input("insertCompositionText", "测试", true)
    t.composition("compositionend", "测试")
    await tick(48)
    t.key("keydown", 229, "，")
    await tick(20)
    expect(t.textarea.value).toBe("测试")
    t.input("insertText", "，")
    await tick()
    expect(t.sent.join("")).toBe("测试，")
  })
})

describe("bindTouchTapFocus", () => {
  type Point = { clientX: number; clientY: number }

  function touchList(points: Point[]) {
    const list = points.map((point, index) => ({
      identifier: index,
      clientX: point.clientX,
      clientY: point.clientY,
      pageX: point.clientX,
      pageY: point.clientY,
      target: document.body,
    }))
    return Object.assign(list, {
      item: (index: number) => list[index] ?? null,
    })
  }

  function touchEvent(
    type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
    touches: Point[],
    changedTouches: Point[] = touches
  ) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    const active = touchList(touches)
    Object.defineProperty(event, "touches", { value: active })
    Object.defineProperty(event, "targetTouches", { value: active })
    Object.defineProperty(event, "changedTouches", {
      value: touchList(changedTouches),
    })
    return event
  }

  function setup(keyboardOpen = false) {
    const host = document.createElement("div")
    const textarea = document.createElement("textarea")
    host.appendChild(textarea)
    document.body.appendChild(host)
    let softKeyboardOpen = keyboardOpen
    const calls: string[] = []
    const term = {
      textarea,
      focus: vi.fn(() => {
        calls.push("focus")
        textarea.focus()
      }),
      blur: vi.fn(() => {
        calls.push("blur")
        textarea.blur()
      }),
    }
    const onLongPress = vi.fn()
    const disposable = bindTouchTapFocus({
      host,
      term,
      isSoftKeyboardOpen: () => softKeyboardOpen,
      onLongPress,
    })
    return {
      host,
      textarea,
      term,
      calls,
      onLongPress,
      setKeyboardOpen: (open: boolean) => {
        softKeyboardOpen = open
      },
      dispose: () => {
        disposable.dispose()
        host.remove()
      },
    }
  }

  describe("long press", () => {
    const at = { clientX: 50, clientY: 80 }
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it("fires while the finger is held still and does not count as a tap", () => {
      const ctx = setup()
      ctx.host.dispatchEvent(touchEvent("touchstart", [at]))
      vi.advanceTimersByTime(499)
      expect(ctx.onLongPress).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(ctx.onLongPress).toHaveBeenCalledTimes(1)
      ctx.host.dispatchEvent(touchEvent("touchend", [], [at]))
      expect(ctx.calls).toEqual([])
      ctx.dispose()
    })

    it.each([
      ["scrolling", touchEvent("touchmove", [{ clientX: 50, clientY: 92 }])],
      [
        "pinching",
        touchEvent("touchstart", [at, { clientX: 120, clientY: 80 }]),
      ],
      ["lifting early", touchEvent("touchend", [], [at])],
      ["a system cancel", touchEvent("touchcancel", [], [at])],
    ])("is cancelled by %s", (_name, event) => {
      const ctx = setup()
      ctx.host.dispatchEvent(touchEvent("touchstart", [at]))
      vi.advanceTimersByTime(200)
      ctx.host.dispatchEvent(event)
      vi.advanceTimersByTime(1000)
      expect(ctx.onLongPress).not.toHaveBeenCalled()
      ctx.dispose()
    })

    it("is cancelled when the terminal is disposed", () => {
      const ctx = setup()
      ctx.host.dispatchEvent(touchEvent("touchstart", [at]))
      ctx.dispose()
      vi.advanceTimersByTime(1000)
      expect(ctx.onLongPress).not.toHaveBeenCalled()
    })
  })

  it("focuses the terminal on a single-finger tap", () => {
    const ctx = setup()
    ctx.host.dispatchEvent(
      touchEvent("touchstart", [{ clientX: 50, clientY: 80 }])
    )
    ctx.host.dispatchEvent(
      touchEvent("touchend", [], [{ clientX: 52, clientY: 81 }])
    )
    expect(ctx.calls).toEqual(["focus"])
    ctx.dispose()
  })

  it("blurs then focuses when already focused while the soft keyboard is closed", () => {
    const ctx = setup(false)
    ctx.textarea.focus()
    expect(document.activeElement).toBe(ctx.textarea)

    ctx.host.dispatchEvent(
      touchEvent("touchstart", [{ clientX: 50, clientY: 80 }])
    )
    ctx.host.dispatchEvent(
      touchEvent("touchend", [], [{ clientX: 50, clientY: 80 }])
    )
    expect(ctx.calls).toEqual(["blur", "focus"])
    ctx.dispose()
  })

  it("keeps focus without blurring when the soft keyboard is already open", () => {
    const ctx = setup(true)
    ctx.textarea.focus()

    ctx.host.dispatchEvent(
      touchEvent("touchstart", [{ clientX: 50, clientY: 80 }])
    )
    ctx.host.dispatchEvent(
      touchEvent("touchend", [], [{ clientX: 50, clientY: 80 }])
    )
    expect(ctx.calls).toEqual([])
    ctx.dispose()
  })

  it("ignores touch drags beyond the tap slop threshold", () => {
    const ctx = setup()
    ctx.host.dispatchEvent(
      touchEvent("touchstart", [{ clientX: 50, clientY: 80 }])
    )
    ctx.host.dispatchEvent(
      touchEvent("touchmove", [{ clientX: 50, clientY: 92 }])
    )
    ctx.host.dispatchEvent(
      touchEvent("touchend", [], [{ clientX: 50, clientY: 92 }])
    )
    expect(ctx.calls).toEqual([])
    ctx.dispose()
  })

  it("ignores multi-touch gestures such as pinch-to-zoom", () => {
    const ctx = setup()
    ctx.host.dispatchEvent(
      touchEvent("touchstart", [{ clientX: 50, clientY: 80 }])
    )
    ctx.host.dispatchEvent(
      touchEvent("touchstart", [
        { clientX: 50, clientY: 80 },
        { clientX: 120, clientY: 80 },
      ])
    )
    ctx.host.dispatchEvent(
      touchEvent(
        "touchend",
        [{ clientX: 50, clientY: 80 }],
        [{ clientX: 120, clientY: 80 }]
      )
    )
    ctx.host.dispatchEvent(
      touchEvent("touchend", [], [{ clientX: 50, clientY: 80 }])
    )
    expect(ctx.calls).toEqual([])
    ctx.dispose()
  })

  it("stops responding after dispose", () => {
    const ctx = setup()
    ctx.dispose()
    ctx.host.dispatchEvent(
      touchEvent("touchstart", [{ clientX: 50, clientY: 80 }])
    )
    ctx.host.dispatchEvent(
      touchEvent("touchend", [], [{ clientX: 50, clientY: 80 }])
    )
    expect(ctx.calls).toEqual([])
  })
})
