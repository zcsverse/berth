import { describe, expect, it, vi, beforeEach } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  MobileTerminalKeys,
  MobileTerminalSelectSheet,
} from "./mobile-terminal-keys"

const sendInput = vi.fn()
const { toastError, toastSuccess } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: { error: toastError, success: toastSuccess },
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => {
    const map: Record<string, string> = {
      ctrl: "Ctrl",
      escape: "Escape",
      tab: "Tab",
      ctrlC: "Ctrl+C",
      shiftTab: "Shift+Tab",
      up: "Up",
    }
    return map[key] ?? key
  },
}))

vi.mock("@/stores/terminal-runtime-store", () => ({
  getTerminalRuntimeActions: () => ({
    sendInput,
  }),
}))

function decode(data: Uint8Array | string): string {
  if (typeof data === "string") return data
  return new TextDecoder().decode(data)
}

describe("MobileTerminalKeys", () => {
  const noop = { onPaste: () => true, onSelect: () => {} }

  beforeEach(() => {
    sendInput.mockReset()
    toastError.mockReset()
    toastSuccess.mockReset()
  })

  it("emits the extra keys through the personal-console input path", async () => {
    const user = userEvent.setup()
    const onCtrl = vi.fn()
    render(
      <MobileTerminalKeys
        terminalId="t1"
        ctrlArmed={false}
        onCtrlArmedChange={onCtrl}
        keyboardOpen
        {...noop}
      />
    )

    for (const name of ["Ctrl+C", "Escape", "Tab", "Shift+Tab", "Up"])
      await user.click(screen.getByRole("button", { name }))

    expect(sendInput.mock.calls.map((call) => decode(call[1]))).toEqual([
      "\u0003",
      "\u001b",
      "\t",
      "\u001b[Z",
      "\u001b[A",
    ])
    expect(sendInput.mock.calls.every((call) => call[0] === "t1")).toBe(true)
  })

  it("a tap fires on touchend without a click (iOS would blur the terminal); a swipe does not", () => {
    render(
      <MobileTerminalKeys
        terminalId="t1"
        ctrlArmed={false}
        onCtrlArmedChange={() => {}}
        keyboardOpen
        {...noop}
      />
    )
    const tab = screen.getByRole("button", { name: "Tab" })
    const at = (x: number) => [{ clientX: x, clientY: 10 }]

    fireEvent.touchStart(tab, { touches: at(50) })
    const tapped = fireEvent.touchEnd(tab, { changedTouches: at(52) })
    expect(tapped).toBe(false) // 默认动作被取消：不产生点击，也不让输入框失焦
    expect(sendInput.mock.calls.map((call) => decode(call[1]))).toEqual(["\t"])

    fireEvent.touchStart(tab, { touches: at(50) })
    fireEvent.touchEnd(tab, { changedTouches: at(120) })
    expect(sendInput).toHaveBeenCalledTimes(1)
  })

  it("holding an arrow repeats it until release; a swipe stops the repeat", () => {
    vi.useFakeTimers()
    render(
      <MobileTerminalKeys
        terminalId="t1"
        ctrlArmed={false}
        onCtrlArmedChange={() => {}}
        keyboardOpen
        {...noop}
      />
    )
    const up = screen.getByRole("button", { name: "Up" })
    const at = (x: number) => [{ clientX: x, clientY: 10 }]

    fireEvent.touchStart(up, { touches: at(50) })
    vi.advanceTimersByTime(400 + 60 * 2)
    fireEvent.touchEnd(up, { changedTouches: at(50) })
    // 按住期间发了 3 次，松手不再补一次。
    expect(sendInput).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(1000)
    expect(sendInput).toHaveBeenCalledTimes(3)

    // 横划键行：不连发，也不算点按。
    sendInput.mockReset()
    fireEvent.touchStart(up, { touches: at(50) })
    fireEvent.touchMove(up, { touches: at(90) })
    vi.advanceTimersByTime(1000)
    fireEvent.touchEnd(up, { changedTouches: at(90) })
    expect(sendInput).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it("the collapsed corner button opens the bar on a touch tap (no click), and a swipe over it does not", () => {
    render(
      <MobileTerminalKeys
        terminalId="t1"
        ctrlArmed={false}
        onCtrlArmedChange={() => {}}
        keyboardOpen={false}
        {...noop}
      />
    )
    const at = (x: number) => [{ clientX: x, clientY: 10 }]
    const open = screen.getByRole("button", { name: "openKeys" })
    fireEvent.touchStart(open, { touches: at(50) })
    fireEvent.touchEnd(open, { changedTouches: at(120) })
    expect(screen.queryByRole("button", { name: "Tab" })).toBeNull()

    fireEvent.touchStart(open, { touches: at(50) })
    const tapped = fireEvent.touchEnd(open, { changedTouches: at(51) })
    expect(tapped).toBe(false)
    expect(screen.getByRole("button", { name: "Tab" })).toBeTruthy()
  })

  it("collapses to a corner button when the keyboard is closed, expands on tap, and keeps a stable key layout", async () => {
    const user = userEvent.setup()
    render(
      <MobileTerminalKeys
        terminalId="t1"
        ctrlArmed={false}
        onCtrlArmedChange={() => {}}
        keyboardOpen={false}
        {...noop}
      />
    )
    expect(screen.queryByRole("button", { name: "Tab" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "openKeys" }))

    await user.click(screen.getByRole("button", { name: "enter" }))
    expect(decode(sendInput.mock.calls[0][1])).toBe("\r")
    expect(screen.getByRole("button", { name: "Ctrl" })).toBeTruthy()

    const labels = screen
      .getAllByRole("button")
      .map((b) => b.textContent)
      .filter(Boolean)
    expect(labels.slice(0, 9)).toEqual([
      "Esc",
      "Tab",
      "^C",
      "↑",
      "↓",
      "←",
      "→",
      "⏎",
      "Ctrl",
    ])

    await user.click(screen.getByRole("button", { name: "closeKeys" }))
    expect(screen.queryByRole("button", { name: "Tab" })).toBeNull()
  })

  it("Ctrl arms the modifier instead of sending; any key disarms it", async () => {
    const user = userEvent.setup()
    const onCtrl = vi.fn()
    render(
      <MobileTerminalKeys
        terminalId="t1"
        ctrlArmed
        onCtrlArmedChange={onCtrl}
        keyboardOpen
        {...noop}
      />
    )
    await user.click(screen.getByRole("button", { name: "Ctrl" }))
    expect(onCtrl).toHaveBeenLastCalledWith(false)
    expect(sendInput).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Tab" }))
    expect(onCtrl).toHaveBeenLastCalledWith(false)
  })

  it("paste reads the clipboard and reports a rejected multi-line paste", async () => {
    const user = userEvent.setup()
    const onPaste = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false)
    const readText = vi.fn().mockResolvedValue("a\nb")
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText },
    })
    render(
      <MobileTerminalKeys
        terminalId="t1"
        ctrlArmed={false}
        onCtrlArmedChange={vi.fn()}
        keyboardOpen
        onPaste={onPaste}
        onSelect={vi.fn()}
      />
    )
    await user.click(screen.getByRole("button", { name: "paste" }))
    expect(onPaste).toHaveBeenLastCalledWith("a\nb")
    expect(toastError).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "paste" }))
    expect(toastError).toHaveBeenCalledWith("pasteMultiline")
  })

  it("paste falls back to a prompt without clipboard.readText (plain HTTP)", async () => {
    const user = userEvent.setup()
    const onPaste = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {},
    })
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("ls")
    render(
      <MobileTerminalKeys
        terminalId="t1"
        ctrlArmed={false}
        onCtrlArmedChange={vi.fn()}
        keyboardOpen
        onPaste={onPaste}
        onSelect={vi.fn()}
      />
    )
    await user.click(screen.getByRole("button", { name: "paste" }))
    expect(prompt).toHaveBeenCalled()
    expect(onPaste).toHaveBeenCalledWith("ls")
    prompt.mockRestore()
  })

  it("select opens the native selection sheet", async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <MobileTerminalKeys
        terminalId="t1"
        ctrlArmed={false}
        onCtrlArmedChange={vi.fn()}
        keyboardOpen
        onPaste={() => true}
        onSelect={onSelect}
      />
    )
    await user.click(screen.getByRole("button", { name: "select" }))
    expect(onSelect).toHaveBeenCalledOnce()
    expect(sendInput).not.toHaveBeenCalled()
  })

  it("the selection sheet shows plain selectable text and closes", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <MobileTerminalSelectSheet
        before={"old line\n"}
        after="current screen"
        fontFamily="monospace"
        onClose={onClose}
      />
    )
    expect(screen.getByText(/old line/).textContent).toContain("current screen")
    await user.click(screen.getByRole("button", { name: "done" }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})
