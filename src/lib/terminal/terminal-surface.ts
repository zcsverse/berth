import type { IDisposable, Terminal } from "@xterm/xterm"
import {
  bindLinuxWebKitTerminalIme,
  isLinuxWebKitImeEnvironment,
  type LinuxWebKitTerminalImeTarget,
} from "./linux-webkit-ime"

const DEFAULT_FONT_READY_TIMEOUT_MS = 1500

export interface TerminalFontSet {
  check: (font: string) => boolean
  ready: PromiseLike<unknown>
}

export async function waitForTerminalFont(
  fontFamily: string,
  options?: {
    fonts?: TerminalFontSet
    timeoutMs?: number
  }
): Promise<"ready" | "timeout" | "unsupported"> {
  const fonts =
    options?.fonts ??
    (typeof document === "undefined" ? undefined : document.fonts)
  if (!fonts) return "unsupported"
  if (fonts.check(`16px ${fontFamily}`)) return "ready"

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<"timeout">((resolve) => {
    timeoutHandle = setTimeout(
      () => resolve("timeout"),
      options?.timeoutMs ?? DEFAULT_FONT_READY_TIMEOUT_MS
    )
  })
  const ready: Promise<"ready"> = Promise.resolve(fonts.ready).then(
    () => "ready"
  )
  const result = await Promise.race([ready, timeout])
  if (timeoutHandle) clearTimeout(timeoutHandle)
  return result
}

/**
 * xterm 的 DOM 渲染器每次 resize 都把同一段 CSS 写回自己的 `<style>`。WebKitGTK
 * 对任何 `<style>` 写入都会重算整个文档的样式，本应用一次约 100ms，正好卡在
 * resize 之后那一帧。内容没变时跳过写入；主题等真实变更照常生效。
 */
export function skipUnchangedXtermStyleWrites(host: HTMLElement): void {
  const text = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")
  if (!text?.get || !text.set) return
  const { get, set } = text
  for (const style of host.querySelectorAll<HTMLStyleElement>(
    ".xterm-screen > style"
  )) {
    Object.defineProperty(style, "textContent", {
      configurable: true,
      get() {
        return get.call(this)
      },
      set(value: string | null) {
        if (get.call(this) !== value) set.call(this, value)
      },
    })
  }
}

type HistoryResetTerminal = Pick<Terminal, "scrollToBottom" | "buffer">

/**
 * 用户往上翻着时退出全屏程序（vim、less、分页器离开 alternate screen），xterm 回到进入前
 * 翻到的旧位置、不再跟底部（要按回车才回来）；这里回到跟随底部。
 * 清 scrollback（ED3 `CSI 3 J`）后回底部由 xterm 6.1 自己处理，不再在这里补。
 */
export function followBottomOnHistoryReset(
  term: HistoryResetTerminal
): IDisposable {
  return term.buffer.onBufferChange((buffer) => {
    if (buffer.type === "normal") term.scrollToBottom()
  })
}

/**
 * 键盘弹出时终端上移的距离：保持光标行可见，同时尽量露出底部（TUI 的输入框、状态栏
 * 都在底部）。`fullHeight` 是终端保持的原高度，`visibleHeight` 是键盘上方剩下的高度。
 */
export function keyboardPanOffset(options: {
  fullHeight: number
  visibleHeight: number
  rows: number
  cursorY: number
}): number {
  const overflow = options.fullHeight - options.visibleHeight
  if (overflow <= 0) return 0
  const rowHeight = options.fullHeight / Math.max(options.rows, 1)
  return Math.min(overflow, Math.max(0, options.cursorY * rowHeight))
}

/** 低于这个差值当作浏览器工具栏伸缩，不是软键盘。 */
const SOFT_KEYBOARD_MIN_HEIGHT = 120

function softKeyboardOpen(): boolean {
  const viewport = window.visualViewport
  return (
    !!viewport &&
    window.innerHeight - viewport.height > SOFT_KEYBOARD_MIN_HEIGHT
  )
}

type KeyboardPanTerminal = Pick<Terminal, "rows" | "buffer" | "onCursorMove">

/**
 * 手机软键盘开合只改高度不改宽度。照常 resize 会让每个普通屏 TUI（Claude Code、pi、
 * Ink 系）收到 SIGWINCH 后清 scrollback 整屏重绘，远程还要重传整段内容。这里在
 * 「同宽变矮」时把终端钉在原高度、整体上移露出光标行，PTY 行数不变；宽度变化（旋转）
 * 或高度恢复时解除，照常 resize。思路同 termux-nowinch：丢弃仅行数变化的 SIGWINCH。
 *
 * 键盘是否弹出看 visualViewport 比布局视口矮了多少（iOS Safari、Android Chrome 都只缩
 * visualViewport）；两者一起缩的浏览器判断不出，退回照常 resize。键行出现等别的同宽缩高
 * 不在键盘期间，照常 resize。
 */
export function bindMobileKeyboardPan(options: {
  /** xterm 的容器（被钉高、被平移）。 */
  host: HTMLElement
  /** 外层裁切框，尺寸随键盘变化。 */
  frame: HTMLElement
  term: KeyboardPanTerminal
  isEnabled: () => boolean
  /** 软键盘是否弹起；由调用方传入 `useVisualViewportInsets` 维护的单一权威状态，缺省回退 visualViewport 差值。 */
  isSoftKeyboardOpen?: () => boolean
  /** 键盘弹起时底部悬浮键栏占用的像素高度，扣除后确保最底行光标也不被键栏遮挡。 */
  bottomInsetPx?: () => number
}): IDisposable & { isPinned: () => boolean } {
  const {
    host,
    frame,
    term,
    isEnabled,
    isSoftKeyboardOpen = softKeyboardOpen,
    bottomInsetPx,
  } = options
  let full: { width: number; height: number } | null = null
  let pinned = false

  const pan = () => {
    if (!pinned || !full) return
    const inset = Math.max(0, bottomInsetPx?.() ?? 0)
    const offset = keyboardPanOffset({
      fullHeight: full.height,
      visibleHeight: Math.max(0, frame.clientHeight - inset),
      rows: term.rows,
      cursorY: term.buffer.active.cursorY,
    })
    host.style.transform = offset > 0 ? `translateY(${-offset}px)` : ""
  }
  const unpin = () => {
    if (!pinned) return
    pinned = false
    host.style.height = ""
    host.style.transform = ""
  }
  const onFrameResize = () => {
    const width = frame.clientWidth
    const height = frame.clientHeight
    const keyboardOpen = isSoftKeyboardOpen()
    // 软键盘已弹起时首次测量的终端看到的是半屏高度，不能错记成满高；等键盘收起后再记基准。
    if (isEnabled() && keyboardOpen && !full) return
    if (
      !isEnabled() ||
      !keyboardOpen ||
      !full ||
      width !== full.width ||
      height >= full.height
    ) {
      full = { width, height }
      unpin()
      return
    }
    pinned = true
    host.style.height = `${full.height}px`
    pan()
  }

  const observer = new ResizeObserver(onFrameResize)
  observer.observe(frame)
  const cursor = term.onCursorMove(pan)
  return {
    isPinned: () => pinned,
    dispose: () => {
      observer.disconnect()
      cursor.dispose()
      unpin()
    },
  }
}

/** 触屏轻点允许的最大手指位移（与触摸滚动的 6px 死区对齐）。 */
const TOUCH_TAP_SLOP_PX = 6
/** 单指按住不动这么久算长按（同 iOS / Android 系统长按）。 */
const TOUCH_LONG_PRESS_MS = 500

type TouchTapFocusTerminal = {
  textarea?: HTMLTextAreaElement
  focus: () => void
  blur: () => void
}

/**
 * 触屏轻点终端时同步唤起软键盘。
 * 1. xterm 6.1 的 Gesture 在 document 的 `touchstart` 上对 `.xterm-screen` 内的触摸调用了
 *    `preventDefault()`，移动浏览器因此不再合成 `mousedown`，而 xterm 仅在 `mousedown` 里
 *    调用 `focus()`，导致点在终端主体区域时无法弹起软键盘；
 * 2. 页面打开/切 tab 自动 `term.focus()` 或 Android 返回键收起键盘后，`term.textarea` 仍是
 *    `activeElement` 但软键盘已收起；此时直接再调 `focus()` 在移动浏览器上为空操作，需在
 *    `touchend` 用户手势内先 `blur()` 再 `focus()` 重新唤起（键盘已弹起时则不 `blur()`，
 *    避免闪烁或打断正在进行的 IME 组合）。
 *
 * 单指按住不动则触发 `onLongPress`，松手不再当轻点；滚动、双指捏合都会取消它。
 */
export function bindTouchTapFocus(options: {
  host: HTMLElement
  term: TouchTapFocusTerminal
  isSoftKeyboardOpen: () => boolean
  onLongPress: () => void
}): IDisposable {
  const { host, term, isSoftKeyboardOpen, onLongPress } = options
  let start: { x: number; y: number } | null = null
  let moved = false
  let multiTouch = false
  let longPressTimer: ReturnType<typeof setTimeout> | undefined

  const reset = () => {
    clearTimeout(longPressTimer)
    start = null
    moved = false
    multiTouch = false
  }

  const onTouchStart = (event: TouchEvent) => {
    clearTimeout(longPressTimer)
    if (event.touches.length === 1 && !multiTouch) {
      const touch = event.touches[0]
      start = { x: touch.clientX, y: touch.clientY }
      moved = false
      longPressTimer = setTimeout(() => {
        // 清掉起点：随后的松手不算轻点，不弹键盘。
        start = null
        onLongPress()
      }, TOUCH_LONG_PRESS_MS)
      return
    }
    multiTouch = true
    start = null
  }

  const onTouchMove = (event: TouchEvent) => {
    if (event.touches.length > 1) {
      clearTimeout(longPressTimer)
      multiTouch = true
      start = null
      return
    }
    if (!start || moved) return
    const touch = event.touches[0]
    if (!touch) return
    if (
      Math.abs(touch.clientX - start.x) >= TOUCH_TAP_SLOP_PX ||
      Math.abs(touch.clientY - start.y) >= TOUCH_TAP_SLOP_PX
    ) {
      moved = true
      clearTimeout(longPressTimer)
    }
  }

  const onTouchEnd = (event: TouchEvent) => {
    // 多指松开过程中还有手指留在屏幕上，等全部抬起再复位。
    if (event.touches.length > 0) return
    const end = event.changedTouches[0]
    const isTap =
      !multiTouch &&
      start !== null &&
      !moved &&
      (!end ||
        (Math.abs(end.clientX - start.x) < TOUCH_TAP_SLOP_PX &&
          Math.abs(end.clientY - start.y) < TOUCH_TAP_SLOP_PX))
    reset()
    if (!isTap) return

    const textarea = term.textarea
    const alreadyFocused =
      !!textarea && textarea.ownerDocument.activeElement === textarea
    if (alreadyFocused && isSoftKeyboardOpen()) return
    if (alreadyFocused) term.blur()
    term.focus()
  }

  host.addEventListener("touchstart", onTouchStart, { passive: true })
  host.addEventListener("touchmove", onTouchMove, { passive: true })
  host.addEventListener("touchend", onTouchEnd, { passive: true })
  host.addEventListener("touchcancel", reset, { passive: true })
  return {
    dispose: () => {
      clearTimeout(longPressTimer)
      host.removeEventListener("touchstart", onTouchStart)
      host.removeEventListener("touchmove", onTouchMove)
      host.removeEventListener("touchend", onTouchEnd)
      host.removeEventListener("touchcancel", reset)
    },
  }
}

type DeferredInsertTerminal = {
  element?: HTMLElement
  input: (data: string, wasUserInput?: boolean) => void
}

/**
 * iOS 键盘（实测自带简体拼音键盘）直接点符号：`keydown`（keyCode 229、key 是该字符、不在组合中）→
 * `input`（insertText），没有组合事件。xterm 对 229 记下 textarea 值、`setTimeout(0)` 后比对
 * 差异发送，但 iOS 把字符写进 textarea 晚于这一拍，比出来没变化；随后的 `input` 又因
 * `_keyDownSeen`（到 keyup 才清）被 xterm 忽略——字符两头落空。长按弹出的符号、拼音选字走
 * 组合事件，xterm 在 compositionend 发送，不受影响。
 *
 * 这里在宿主元素捕获阶段（先于 xterm 挂在 textarea 上的监听）接管这一种：拦下那个 keydown
 * （xterm 不再起差异比对），之后这个字符只由这里发：紧随的非组合 `input` 只要带 data
 * （insertText 之外也认，如 insertFromComposition），就拦下它自己发一次。期间进入组合
 * （compositionstart 或组合中的 input）就放手，由 xterm 的组合路径在 compositionend 发送。
 * 只认「单字符 key」：Android Gboard 的 229 是 `Unidentified`（退格靠 xterm 比对），不动。
 *
 * 只在 iOS（WebKit + 触屏）挂：macOS Chromium 拼音输入法每个新词首字母也是
 * keydown 229 / 不在组合中 / 单字符 key，桌面 Chromium 交还 xterm 的 CompositionHelper。
 */
export function sendDeferredKeyCode229Inserts(
  term: DeferredInsertTerminal
): IDisposable {
  const host = term.element
  if (!host) return { dispose: () => {} }
  // 等待 input 的那个键；只由它自己的 keyup、紧随的 input 或组合开始清掉，
  // 别的键的 keydown / keyup（连打重叠）不动它。
  let pending: { key: string; code: string } | null = null

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.keyCode !== 229 || event.isComposing || event.key.length !== 1) {
      return
    }
    pending = { key: event.key, code: event.code }
    event.stopPropagation()
  }
  const onInput = (event: Event) => {
    if (!pending) return
    pending = null
    const input = event as InputEvent
    // 组合中交给 xterm 的组合路径；没有 data 说明没插入字符，也没有可丢的。
    if (input.isComposing || !input.data) return
    event.stopPropagation()
    term.input(input.data)
  }
  const onCompositionStart = () => {
    pending = null
  }
  const onKeyUp = (event: KeyboardEvent) => {
    if (
      pending &&
      (event.key === pending.key ||
        (!!event.code && event.code === pending.code))
    ) {
      pending = null
    }
  }

  host.addEventListener("keydown", onKeyDown, true)
  host.addEventListener("input", onInput, true)
  host.addEventListener("compositionstart", onCompositionStart, true)
  host.addEventListener("keyup", onKeyUp, true)
  return {
    dispose: () => {
      host.removeEventListener("keydown", onKeyDown, true)
      host.removeEventListener("input", onInput, true)
      host.removeEventListener("compositionstart", onCompositionStart, true)
      host.removeEventListener("keyup", onKeyUp, true)
    },
  }
}

/**
 * xterm 的隐藏 textarea 只在回车时清空：一行里每次选字都累积进去（实测 iOS 上值一直变长）。
 * 组合期间 xterm 把它摆到光标处、宽度等于预览层，`white-space: nowrap` 下插入点跑到右边缘
 * 以外，iOS 为让插入点可见把整页往右平移。这里在每次组合结束、xterm 发完（它在
 * compositionend 后 `setTimeout(0)` 读值）之后清空；其间有按键就跳过这次，免得打乱 xterm
 * 对 229 按键「记旧值、比新值」的差异发送。
 */
export function clearImeTextareaAfterCommit(term: {
  textarea?: HTMLTextAreaElement
}): IDisposable {
  const textarea = term.textarea
  if (!textarea) return { dispose: () => {} }
  let timer: ReturnType<typeof setTimeout> | null = null
  const cancel = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }
  const onCompositionEnd = () => {
    cancel()
    timer = setTimeout(() => {
      timer = null
      if (textarea.value !== "") textarea.value = ""
    }, 50)
  }
  // 取消监听挂在 document 捕获阶段：宿主上的捕获监听（如 sendDeferredKeyCode229Inserts）
  // 会 stopPropagation，挂在 textarea 上就收不到。
  const doc = textarea.ownerDocument
  const onCancelEvent = (event: Event) => {
    if (event.target === textarea) cancel()
  }
  textarea.addEventListener("compositionend", onCompositionEnd)
  doc.addEventListener("keydown", onCancelEvent, true)
  doc.addEventListener("compositionstart", onCancelEvent, true)
  return {
    dispose: () => {
      cancel()
      textarea.removeEventListener("compositionend", onCompositionEnd)
      doc.removeEventListener("keydown", onCancelEvent, true)
      doc.removeEventListener("compositionstart", onCancelEvent, true)
    },
  }
}

export type TerminalImeEnvironment = {
  isLinux: boolean
  isWebKit: boolean
  /** `navigator.maxTouchPoints > 0` */
  isTouch: boolean
}

/**
 * 终端 IME 补丁的唯一入口：按内核 + 输入方式决定挂哪些。
 * - Linux WebKitGTK：`bindLinuxWebKitTerminalIme`；
 * - iOS（WebKit + 触屏；iPadOS Safari 的 UA 冒充 macOS，所以不按平台名判断，iOS 上所有浏览器都是
 *   WebKit）：`sendDeferredKeyCode229Inserts` + `clearImeTextareaAfterCommit`；
 * - 桌面 Chromium（Electron，任意 OS）一个都不挂，交给 xterm 自己的 CompositionHelper。
 */
export function bindTerminalImeWorkarounds(
  term: LinuxWebKitTerminalImeTarget &
    DeferredInsertTerminal & {
      textarea?: HTMLTextAreaElement
    },
  env: TerminalImeEnvironment
): IDisposable {
  if (isLinuxWebKitImeEnvironment(env)) {
    return { dispose: bindLinuxWebKitTerminalIme(term, env) }
  }
  if (!env.isWebKit || !env.isTouch) return { dispose: () => {} }
  const inserts = sendDeferredKeyCode229Inserts(term)
  const textarea = clearImeTextareaAfterCommit(term)
  return {
    dispose: () => {
      inserts.dispose()
      textarea.dispose()
    },
  }
}
