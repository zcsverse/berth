import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import {
  buildMonthGrid,
  MiniCalendar,
  nextMondayFrom,
  TimeInput,
} from "./todo-date-time-picker"

function wrap(ui: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="en" messages={en}>
      {ui}
    </NextIntlClientProvider>
  )
}

describe("todo-date-time-picker", () => {
  afterEach(() => {
    cleanup()
  })

  it("calculates next Monday and builds a 42-cell Monday-first calendar grid", () => {
    // 2026-12-16 is Wednesday -> next Monday is 2026-12-21
    expect(nextMondayFrom("2026-12-16")).toBe("2026-12-21")
    // 2026-12-21 is Monday -> next Monday is 2026-12-28
    expect(nextMondayFrom("2026-12-21")).toBe("2026-12-28")

    const cells = buildMonthGrid(2026, 11) // Dec 2026
    expect(cells).toHaveLength(42)
    // Dec 1, 2026 is Tuesday -> index 0 is Nov 30, 2026 (Monday)
    expect(cells[0]).toEqual({ ymd: "2026-11-30", day: 30, inMonth: false })
    expect(cells[1]).toEqual({ ymd: "2026-12-01", day: 1, inMonth: true })
  })

  it("lets user navigate months and pick a concrete date in MiniCalendar", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      wrap(
        <MiniCalendar
          value="2026-12-16"
          today="2026-12-16"
          onChange={onChange}
        />
      )
    )

    expect(screen.getByText("December 2026")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "2026-12-25" }))
    expect(onChange).toHaveBeenCalledWith("2026-12-25")

    await user.click(screen.getByRole("button", { name: "Next month" }))
    expect(screen.getByText("January 2027")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "2027-01-05" }))
    expect(onChange).toHaveBeenCalledWith("2027-01-05")
  })

  it("supports exact HH:MM typing, arrow stepping, and quick time presets", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(wrap(<TimeInput value="09:00" onChange={onChange} />))

    const hourInput = screen.getByLabelText("Hour")
    const minuteInput = screen.getByLabelText("Minute")

    fireEvent.focus(hourInput)
    fireEvent.change(hourInput, { target: { value: "14" } })
    expect(onChange).toHaveBeenCalledWith("14:00")

    fireEvent.focus(minuteInput)
    fireEvent.change(minuteInput, { target: { value: "35" } })
    expect(onChange).toHaveBeenCalledWith("09:35")

    // 上方向键微调小时
    fireEvent.keyDown(hourInput, { key: "ArrowUp" })
    expect(onChange).toHaveBeenCalledWith("10:00")

    // 快捷时间胶囊
    await user.click(screen.getByRole("button", { name: "18:00" }))
    expect(onChange).toHaveBeenCalledWith("18:00")
  })
})
