"use client"

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type TouchEvent,
} from "react"
import { ChevronDown, Keyboard } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { getTerminalRuntimeActions } from "@/stores/terminal-runtime-store"
import { cn } from "@/lib/utils"

export type MobileTerminalKeysProps = {
  terminalId: string
  /** Ctrl 已按下：软键盘打的下一个字母按 Ctrl 组合键发送（由 terminal-view 的输入路径消费）。 */
  ctrlArmed: boolean
  onCtrlArmedChange: (armed: boolean) => void
  /** 软键盘弹起时自动贴着键盘上沿展开；收起时回到右下角极简小按钮（可手动点开）。 */
  keyboardOpen: boolean
  /** 把文本粘进终端；返回 false 表示终端不接受（多行但没开 bracketed paste）。 */
  onPaste: (text: string) => boolean
  /** 打开选择面板（原生选字、系统拷贝菜单）。 */
  onSelect: () => void
  className?: string
}

/**
 * 手机软键盘缺的键（同手机终端 App 的额外键行）；`label` 是键帽，`name` 是读屏名。
 * 键位固定不随软键盘开合互换，保持肌肉记忆；粘贴、选择、⇧Tab 排在后面，横划可见。
 */
const LEAD_KEYS = [
  { name: "escape", label: "Esc", data: "\u001b" },
  { name: "tab", label: "Tab", data: "\t" },
  { name: "ctrlC", label: "^C", data: "\u0003" },
  { name: "up", label: "↑", data: "\u001b[A" },
  { name: "down", label: "↓", data: "\u001b[B" },
  { name: "left", label: "←", data: "\u001b[D" },
  { name: "right", label: "→", data: "\u001b[C" },
  { name: "enter", label: "⏎", data: "\r" },
] as const
const SHIFT_TAB_KEY = {
  name: "shiftTab",
  label: "⇧Tab",
  data: "\u001b[Z",
} as const

/** 紧凑悬浮键栏高度（像素与 CSS 一致，供键盘平移计算扣除底部遮挡）。 */
export const MOBILE_TERMINAL_KEYS_HEIGHT_PX = 36
export const MOBILE_TERMINAL_KEYS_HEIGHT = `${MOBILE_TERMINAL_KEYS_HEIGHT_PX}px`

/**
 * 读剪贴板。远程页走 HTTP 时没有 `clipboard.readText`（非安全上下文），退回系统输入框，
 * 用户在里面长按粘贴；该输入框是单行的，多行内容会被合并。
 */
async function readClipboard(promptLabel: string): Promise<string | null> {
  if (typeof navigator.clipboard?.readText === "function") {
    try {
      return await navigator.clipboard.readText()
    } catch {
      return null
    }
  }
  return window.prompt(promptLabel)
}

/** 手指移动超过这么多像素算横划键行，不算点按。 */
const TAP_SLOP_PX = 10
/** 方向键按住这么久开始连发，之后每 HOLD_REPEAT_MS 一次（同系统键盘的按住重复）。 */
const HOLD_DELAY_MS = 400
const HOLD_REPEAT_MS = 60
const REPEAT_KEYS = new Set<string>(["up", "down", "left", "right"])

const keyClass =
  "h-7 min-w-8 shrink-0 rounded px-2 text-xs font-medium active:bg-accent"

export function MobileTerminalKeys({
  terminalId,
  ctrlArmed,
  onCtrlArmedChange,
  keyboardOpen,
  onPaste,
  onSelect,
  className,
}: MobileTerminalKeysProps) {
  const t = useTranslations("Folder.terminal.mobileKeys")
  // 软键盘收起时默认折叠为右下角小按钮；用户手动展开后保持悬浮，直到手动收起或下次软键盘收起。
  const [manualOpen, setManualOpen] = useState(false)
  const [prevKeyboardOpen, setPrevKeyboardOpen] = useState(keyboardOpen)
  if (prevKeyboardOpen !== keyboardOpen) {
    setPrevKeyboardOpen(keyboardOpen)
    if (prevKeyboardOpen && !keyboardOpen) setManualOpen(false)
  }

  const barVisible = keyboardOpen || manualOpen

  // iOS Safari 点按钮会让 xterm 的输入框失焦（只拦 pointerdown 拦不住）：键盘收起、键行随之
  // 卸载，click 还没到就没了。触屏上在 touchend 取消默认动作（不产生点击与失焦）并直接执行；
  // 手指移动过的是在横划键行，不算点按。鼠标、触控板照常走 click。
  const touchStart = useRef<{ x: number; y: number } | null>(null)
  // 按住连发：计时器在跑时 holdTimer 非空；已连发过的这次松手不再补发一次。
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const held = useRef(false)
  const stopHold = () => {
    if (holdTimer.current !== null) clearTimeout(holdTimer.current)
    holdTimer.current = null
  }
  useEffect(() => stopHold, [])
  const startHold = (action: () => void) => {
    stopHold()
    const tick = (delay: number) => {
      holdTimer.current = setTimeout(() => {
        held.current = true
        action()
        tick(HOLD_REPEAT_MS)
      }, delay)
    }
    tick(HOLD_DELAY_MS)
  }
  const tap = (action: () => void, repeat = false) => ({
    onClick: action,
    onTouchStart: repeat
      ? () => {
          held.current = false
          startHold(action)
        }
      : undefined,
    onTouchEnd: (event: TouchEvent) => {
      stopHold()
      if (held.current) {
        held.current = false
        event.preventDefault()
        return
      }
      const start = touchStart.current
      const end = event.changedTouches[0]
      if (
        !start ||
        !end ||
        Math.abs(end.clientX - start.x) > TAP_SLOP_PX ||
        Math.abs(end.clientY - start.y) > TAP_SLOP_PX
      ) {
        return
      }
      event.preventDefault()
      action()
    },
  })
  const send = (data: string) => {
    getTerminalRuntimeActions().sendInput(terminalId, data)
    onCtrlArmedChange(false)
  }
  const paste = async () => {
    const text = await readClipboard(t("pastePrompt"))
    if (!text) return
    if (!onPaste(text)) toast.error(t("pasteMultiline"))
  }
  const keyButton = (
    key: (typeof LEAD_KEYS)[number] | typeof SHIFT_TAB_KEY
  ) => (
    <button
      key={key.name}
      type="button"
      className={cn(keyClass, "bg-muted/70 text-foreground")}
      aria-label={t(key.name)}
      {...tap(() => send(key.data), REPEAT_KEYS.has(key.name))}
    >
      {key.label}
    </button>
  )

  if (!barVisible) {
    return (
      <div
        className={cn(
          "pointer-events-none flex justify-end px-2.5 pb-2.5",
          className
        )}
        data-terminal-mobile-keys="collapsed"
        data-terminal-surface="true"
      >
        <button
          type="button"
          className="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-border/60 bg-card/85 text-muted-foreground shadow-sm backdrop-blur-sm active:bg-accent active:text-foreground"
          aria-label={t("openKeys")}
          onPointerDown={(event) => event.preventDefault()}
          // 在 `tap` 之后：它不连按时 `onTouchStart` 为 undefined，放后面会把记起点的这个覆盖掉
          {...tap(() => setManualOpen(true))}
          onTouchStart={(event) => {
            const touch = event.touches[0]
            touchStart.current = touch
              ? { x: touch.clientX, y: touch.clientY }
              : null
          }}
        >
          <Keyboard className="size-4" />
        </button>
      </div>
    )
  }

  return (
    <div
      className={cn(
        "pointer-events-auto relative flex items-center border-t border-border/60 bg-card/90 backdrop-blur-sm select-none",
        className
      )}
      style={{ height: MOBILE_TERMINAL_KEYS_HEIGHT }}
      data-terminal-mobile-keys="true"
      data-terminal-surface="true"
      // 点键不抢 xterm 的焦点：软键盘保持弹出。
      onPointerDown={(event) => event.preventDefault()}
      onTouchStart={(event) => {
        const touch = event.touches[0]
        touchStart.current = touch
          ? { x: touch.clientX, y: touch.clientY }
          : null
      }}
      // 横划键行：不是按住，停止连发。
      onTouchMove={(event) => {
        const start = touchStart.current
        const touch = event.touches[0]
        if (
          start &&
          touch &&
          (Math.abs(touch.clientX - start.x) > TAP_SLOP_PX ||
            Math.abs(touch.clientY - start.y) > TAP_SLOP_PX)
        ) {
          stopHold()
        }
      }}
      onTouchCancel={stopHold}
    >
      {!keyboardOpen && (
        <button
          type="button"
          className="flex h-full w-8 shrink-0 items-center justify-center border-r border-border/50 text-muted-foreground active:bg-accent active:text-foreground"
          aria-label={t("closeKeys")}
          {...tap(() => setManualOpen(false))}
        >
          <ChevronDown className="size-4" />
        </button>
      )}
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1.5 pr-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {LEAD_KEYS.map(keyButton)}
        <button
          type="button"
          className={cn(
            keyClass,
            ctrlArmed
              ? "bg-primary text-primary-foreground"
              : "bg-muted/70 text-foreground"
          )}
          aria-pressed={ctrlArmed}
          aria-label={t("ctrl")}
          {...tap(() => onCtrlArmedChange(!ctrlArmed))}
        >
          Ctrl
        </button>
        <button
          type="button"
          className={cn(keyClass, "bg-muted/70 text-foreground")}
          {...tap(() => void paste())}
        >
          {t("paste")}
        </button>
        <button
          type="button"
          className={cn(keyClass, "bg-muted/70 text-foreground")}
          {...tap(onSelect)}
        >
          {t("select")}
        </button>
        {keyButton(SHIFT_TAB_KEY)}
      </div>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l from-card/90 to-transparent"
      />
    </div>
  )
}

export type MobileTerminalSelectSheetProps = {
  /** 视口顶行之前的文本（含结尾换行）；面板打开时滚到两段交界，即终端当前位置。 */
  before: string
  after: string
  fontFamily: string
  fontSize?: number
  onClose: () => void
}

/**
 * 盖在终端上的原生文本层：xterm 在触屏上选不了字，这里用 iOS / Android 自带的
 * 长按选字与拷贝菜单。只读快照，打开后的新输出不进来。
 */
export function MobileTerminalSelectSheet({
  before,
  after,
  fontFamily,
  fontSize,
  onClose,
}: MobileTerminalSelectSheetProps) {
  const t = useTranslations("Folder.terminal.mobileKeys")
  const textRef = useRef<HTMLPreElement>(null)
  const anchorRef = useRef<HTMLSpanElement>(null)

  // 只滚面板自己：scrollIntoView 会连带滚动外层 overflow-hidden 容器。
  useLayoutEffect(() => {
    const text = textRef.current
    const anchor = anchorRef.current
    if (text && anchor) text.scrollTop = anchor.offsetTop
  }, [])

  return (
    <div
      className="absolute inset-0 z-30 flex flex-col bg-card"
      data-terminal-select-sheet="true"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b px-2 text-xs text-muted-foreground">
        <span>{t("selectHint")}</span>
        <button
          type="button"
          className={cn(keyClass, "bg-primary text-primary-foreground")}
          onClick={onClose}
        >
          {t("done")}
        </button>
      </div>
      <pre
        ref={textRef}
        className="relative min-h-0 flex-1 overflow-auto p-2 break-all whitespace-pre-wrap select-text"
        style={{ fontFamily, fontSize, WebkitUserSelect: "text" }}
      >
        {before}
        <span ref={anchorRef} />
        {after}
      </pre>
    </div>
  )
}
