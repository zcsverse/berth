import type { Terminal } from "@xterm/xterm"

/**
 * 轻量预测回显（借鉴 Mosh）：远程链路上每个按键的回显要等一个往返（中继上 200ms+），这里先在
 * 光标处画出预测的字符，宿主回显到达后逐字核对：对上的确认收起，对不上整串作废。
 *
 * 只叠一层 DOM，不写进 xterm 缓冲：预测错了也不会改动画面内容、光标或终端状态（SGR、DECSC）。
 *
 * 只预测最稳的情形：普通屏、视口在底部、没开鼠标跟踪、光标右侧整行空白（在行尾打字）、
 * 可打印 ASCII 单字符、不折行。回车、退格、方向键等任何控制输入都清空预测并回到「试探」：
 * 试探中的预测不显示，直到有一个被回显证实（Mosh 的做法）。所以回车后的密码提示等不回显的输入
 * 不会画出来；光标藏起、回显画在别处的 TUI（如 Agent 的输入框）核对不上，也一直停在试探。
 *
 * 回显在 SHOW_DELAY_MS 内到达就不画（局域网下不闪），量级同 VS Code 终端 typeahead 的默认阈值。
 */
const SHOW_DELAY_MS = 30

/** 预测在视口里的位置与内容；`null` 表示不显示。 */
export interface PredictionView {
  row: number
  col: number
  text: string
}

export interface PredictiveEcho {
  /** 用户这次发给终端的输入（onData 之后、实际发送的字节）。 */
  input: (data: string) => void
  dispose: () => void
}

export function createPredictiveEcho(
  term: Terminal,
  render: (view: PredictionView | null) => void = overlayRenderer(term)
): PredictiveEcho {
  // 预测串从 anchor（缓冲区绝对行、列）起；anchor 之前的都已被回显证实。
  let anchor: { row: number; col: number } | null = null
  let pending = ""
  // 最近的预测被回显证实过：之后的预测才显示。
  let confident = false
  let shown = false
  let showTimer: ReturnType<typeof setTimeout> | null = null

  const cursor = () => {
    const buffer = term.buffer.active
    return { row: buffer.baseY + buffer.cursorY, col: buffer.cursorX }
  }

  function hide() {
    if (showTimer !== null) clearTimeout(showTimer)
    showTimer = null
    if (shown) render(null)
    shown = false
  }

  function reset(tentative: boolean) {
    anchor = null
    pending = ""
    if (tentative) confident = false
    hide()
  }

  function draw() {
    const buffer = term.buffer.active
    if (!anchor || !pending || buffer.viewportY !== buffer.baseY) {
      hide()
      return
    }
    shown = true
    render({
      row: anchor.row - buffer.viewportY,
      col: anchor.col,
      text: pending,
    })
  }

  function schedule() {
    if (!confident) return
    if (shown) draw()
    else if (showTimer === null) {
      showTimer = setTimeout(() => {
        showTimer = null
        draw()
      }, SHOW_DELAY_MS)
    }
  }

  function predictable() {
    const buffer = term.buffer.active
    return (
      buffer.type === "normal" &&
      buffer.viewportY === buffer.baseY &&
      term.modes.mouseTrackingMode === "none"
    )
  }

  function input(data: string) {
    if (data.length !== 1 || data < " " || data > "~") {
      reset(true)
      return
    }
    if (!predictable()) {
      reset(false)
      return
    }
    if (!anchor) {
      const at = cursor()
      const rest = term.buffer.active
        .getLine(at.row)
        ?.translateToString(true, at.col)
      if (rest !== "") return
      anchor = at
    }
    // 不预测折行：下一行的位置要看应用怎么处理行尾。
    if (anchor.col + pending.length + 1 >= term.cols) {
      reset(false)
      return
    }
    pending += data
    schedule()
  }

  // 每批输出解析完核对：anchor 起、光标以左的格子与预测逐字相同的算已回显（光标右侧可能是
  // zsh 的灰色补全建议，不算）；之后光标必须正好停在未证实部分的起点，否则整串作废。
  const onParsed = term.onWriteParsed(() => {
    if (!anchor) return
    const at = cursor()
    const line = term.buffer.active.getLine(anchor.row)
    let echoed = 0
    while (
      echoed < pending.length &&
      at.row === anchor.row &&
      anchor.col + echoed < at.col &&
      line?.getCell(anchor.col + echoed)?.getChars() === pending[echoed]
    ) {
      echoed += 1
    }
    if (echoed > 0) {
      confident = true
      anchor = { row: anchor.row, col: anchor.col + echoed }
      pending = pending.slice(echoed)
    }
    if (at.row !== anchor.row || at.col !== anchor.col) {
      reset(true)
      return
    }
    if (!pending) {
      reset(false)
      return
    }
    if (shown) draw()
  })
  const onResize = term.onResize(() => reset(false))
  const onScroll = term.onScroll(() => {
    if (shown) draw()
  })

  return {
    input,
    dispose() {
      onParsed.dispose()
      onResize.dispose()
      onScroll.dispose()
      reset(true)
    },
  }
}

/** 预测画在 `.xterm-screen` 上的一层：每字一格宽、带下划线，末尾一个假光标。 */
function overlayRenderer(term: Terminal) {
  let el: HTMLDivElement | null = null
  return (view: PredictionView | null) => {
    if (!view) {
      el?.remove()
      el = null
      return
    }
    const screen = term.element?.querySelector<HTMLElement>(".xterm-screen")
    if (!screen) return
    if (!el) {
      el = document.createElement("div")
      el.setAttribute("aria-hidden", "true")
      screen.appendChild(el)
    }
    const width = screen.clientWidth / term.cols
    const height = screen.clientHeight / term.rows
    const theme = term.options.theme ?? {}
    el.style.cssText =
      `position:absolute;z-index:10;pointer-events:none;display:flex;` +
      `left:${view.col * width}px;top:${view.row * height}px;height:${height}px;` +
      `line-height:${height}px;font-family:${term.options.fontFamily};` +
      `font-size:${term.options.fontSize}px;color:${theme.foreground ?? "#fff"};` +
      `background:${theme.background ?? "#000"}`
    const cell = (text: string, style: string) => {
      const span = document.createElement("span")
      span.textContent = text
      span.style.cssText = `width:${width}px;text-align:center;white-space:pre;${style}`
      return span
    }
    el.replaceChildren(
      ...[...view.text].map((char) => cell(char, "text-decoration:underline")),
      cell(" ", `background:${theme.cursor ?? theme.foreground ?? "#fff"}`)
    )
  }
}
