import { describe, expect, it } from "vitest"
import type { PersonalTodo } from "./personal-todos"
import {
  groupAllTodos,
  groupForDay,
  moveToDay,
  parseDailyAt,
  parseOnceAt,
  parseWeeklyAt,
  searchTodos,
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
  it("lists one day; overdue only shows with today, done only on its own day", () => {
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
      makeTodo({ id: "done-today", status: "done", due: "2026-12-16" }),
      makeTodo({ id: "done-undated", status: "done" }),
    ]

    const ids = (day: string, keep: string[] = []) =>
      Object.fromEntries(
        Object.entries(
          groupForDay(items, day, "2026-12-16", new Set(keep))
        ).map(([key, list]) => [key, list.map((item) => item.id)])
      )
    const rest = {
      undated: ["unscheduled"],
      recurring: ["daily-1", "weekly-1"],
    }
    expect(ids("2026-12-16")).toEqual({
      overdue: ["overdue-1", "overdue-2"],
      day: ["today-1", "done-today"],
      ...rest,
    })
    expect(ids("2026-12-18")).toEqual({
      overdue: [],
      day: ["once-future"],
      ...rest,
    })
    expect(ids("2026-12-15")).toMatchObject({ overdue: [], day: ["overdue-2"] })
    // 刚勾掉的留在原处
    expect(ids("2026-12-16", ["done-overdue", "done-undated"])).toMatchObject({
      overdue: ["done-overdue", "overdue-1", "overdue-2"],
      undated: ["unscheduled", "done-undated"],
    })
  })

  it("moves the due date and a matching one-off run together, keeping the time", () => {
    const once = {
      kind: "once",
      at: "2026-12-18 09:30",
      enabled: true,
    } as const
    expect(
      moveToDay(
        makeTodo({ id: "a", due: "2026-12-18", schedule: once }),
        "2026-12-20"
      )
    ).toEqual({
      due: "2026-12-20",
      schedule: { ...once, at: "2026-12-20 09:30" },
    })
    expect(
      moveToDay(makeTodo({ id: "b", schedule: once }), "2026-12-20")
    ).toEqual({
      schedule: { ...once, at: "2026-12-20 09:30" },
    })
    // 每天重复的定时不跟着改；没有日期的、挪到原处的都不用改
    const daily = { kind: "daily", at: "09:00", enabled: true } as const
    expect(
      moveToDay(
        makeTodo({ id: "c", due: "2026-12-18", schedule: daily }),
        "2026-12-20"
      )
    ).toEqual({ due: "2026-12-20" })
    expect(
      moveToDay(makeTodo({ id: "d", schedule: daily }), "2026-12-20")
    ).toBeNull()
    expect(
      moveToDay(makeTodo({ id: "e", due: "2026-12-20" }), "2026-12-20")
    ).toBeNull()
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

  it("searches title and body, finished ones last", () => {
    const items = [
      makeTodo({ id: "DNS notes", status: "done" }),
      makeTodo({ id: "Read paper", markdown: "about dns caching" }),
      makeTodo({ id: "Groceries" }),
    ]
    const ids = (query: string) => searchTodos(items, query).map((i) => i.id)
    expect(ids(" dns ")).toEqual(["Read paper", "DNS notes"])
    expect(ids(" ")).toEqual([])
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
