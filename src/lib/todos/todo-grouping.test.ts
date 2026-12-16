import { describe, expect, it } from "vitest"
import type { PersonalTodo } from "./personal-todos"
import {
  groupAllTodos,
  groupScheduledTodos,
  parseDailyAt,
  parseOnceAt,
  parseWeeklyAt,
} from "./todo-grouping"

function makeTodo(
  overrides: Partial<PersonalTodo> & { id: string }
): PersonalTodo {
  return {
    title: overrides.id,
    status: "open",
    due: null,
    schedule: null,
    last_run: null,
    project: null,
    markdown: "",
    ...overrides,
  }
}

describe("todo-grouping", () => {
  it("groups scheduled todos into overdue, concrete dates, and recurring", () => {
    const items: PersonalTodo[] = [
      makeTodo({ id: "overdue-1", due: "2026-12-14" }),
      makeTodo({ id: "overdue-2", due: "2026-12-15" }),
      makeTodo({ id: "today-1", due: "2026-12-16" }),
      makeTodo({
        id: "once-future",
        schedule: { kind: "once", at: "2026-12-18 09:30", enabled: true },
      }),
      makeTodo({
        id: "daily-1",
        schedule: { kind: "daily", at: "09:00", enabled: true },
      }),
      makeTodo({
        id: "weekly-1",
        schedule: { kind: "weekly", at: "mon 10:00", enabled: true },
      }),
      makeTodo({ id: "unscheduled" }),
      makeTodo({ id: "done-overdue", status: "done", due: "2026-12-10" }),
    ]

    const groups = groupScheduledTodos(items, "2026-12-16")
    expect(groups.overdue.map((i) => i.id)).toEqual(["overdue-1", "overdue-2"])
    expect(groups.byDate).toEqual([
      {
        date: "2026-12-16",
        items: [expect.objectContaining({ id: "today-1" })],
      },
      {
        date: "2026-12-18",
        items: [expect.objectContaining({ id: "once-future" })],
      },
    ])
    expect(groups.recurring.map((i) => i.id)).toEqual(["daily-1", "weekly-1"])
  })

  it("splits all todos into open and done", () => {
    const items: PersonalTodo[] = [
      makeTodo({ id: "open-1", status: "open" }),
      makeTodo({ id: "done-1", status: "done" }),
      makeTodo({ id: "open-2", status: "open" }),
    ]
    const groups = groupAllTodos(items)
    expect(groups.open.map((i) => i.id)).toEqual(["open-1", "open-2"])
    expect(groups.done.map((i) => i.id)).toEqual(["done-1"])
  })

  it("parses once, daily, and weekly schedule strings", () => {
    expect(parseOnceAt("2026-12-20 8:05", "2026-12-16")).toEqual({
      date: "2026-12-20",
      time: "08:05",
    })
    expect(parseDailyAt("7:30")).toBe("07:30")
    expect(parseWeeklyAt("wed 14:15")).toEqual({
      weekday: "wed",
      time: "14:15",
    })
    expect(parseWeeklyAt("周五 9:00")).toEqual({
      weekday: "fri",
      time: "09:00",
    })
  })
})
