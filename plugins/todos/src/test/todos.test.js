import { describe, expect, it } from "vitest"
import {
  makeTodo,
  plannedList,
  streak,
  todayList,
  toggle,
} from "../../ui/todos.js"

const TODAY = "2026-11-26"
/** @param {Record<string, unknown>} patch */
const todo = (patch) => ({
  ...makeTodo([], { title: "x" }, "2026-11-01"),
  ...patch,
})

describe("todos", () => {
  it("counts a streak back from today, or from yesterday when today is not checked yet", () => {
    const daily = todo({ repeat: "daily", log: ["2026-11-24", "2026-11-25"] })
    expect(streak(daily, TODAY)).toBe(2)
    expect(streak(toggle(daily, TODAY), TODAY)).toBe(3)
    // 跨月
    expect(
      streak(
        todo({ repeat: "daily", log: ["2026-10-31", "2026-11-01"] }),
        "2026-11-01"
      )
    ).toBe(2)
    expect(streak(todo({ repeat: "daily", log: ["2026-11-23"] }), TODAY)).toBe(
      0
    )
  })

  it("shows daily, due and just-finished items today; future ones only in planned", () => {
    const items = [
      todo({ id: "daily", repeat: "daily" }),
      todo({ id: "nodate" }),
      todo({ id: "overdue", due: "2026-11-20" }),
      todo({ id: "future", due: "2026-12-01" }),
      todo({ id: "doneToday", done: TODAY }),
      todo({ id: "doneBefore", done: "2026-11-25" }),
    ]
    expect(todayList(items, TODAY).map((item) => item.id)).toEqual([
      "daily",
      "nodate",
      "overdue",
      "doneToday",
    ])
    expect(plannedList(items, TODAY).map((item) => item.id)).toEqual(["future"])
  })

  it("toggles a one-off item's done date and a daily item's check-in", () => {
    const once = toggle(todo({}), TODAY)
    expect(once.done).toBe(TODAY)
    expect(toggle(once, TODAY).done).toBeNull()
    const daily = toggle(todo({ repeat: "daily" }), TODAY)
    expect(daily.log).toEqual([TODAY])
    expect(toggle(daily, TODAY).log).toEqual([])
  })

  it("rejects an empty title", () => {
    expect(() => makeTodo([], { title: "  " }, TODAY)).toThrow()
  })
})
