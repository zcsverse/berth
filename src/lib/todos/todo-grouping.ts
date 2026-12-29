import type { PersonalTodo, TodoSchedule } from "./personal-todos"

/** 提取单次定时中的 `YYYY-MM-DD` 日期前缀（如 `"2026-12-16 09:00"` -> `"2026-12-16"`）。 */
export function scheduleOnceDate(schedule: TodoSchedule | null): string | null {
  if (!schedule || !schedule.enabled || schedule.kind !== "once") return null
  const prefix = schedule.at.trim().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(prefix) ? prefix : null
}

/** 判断条目的有效目标日期（优先 `due`，其次已启用的单次定时日期）。 */
export function effectiveTargetDate(todo: PersonalTodo): string | null {
  if (todo.due && /^\d{4}-\d{2}-\d{2}$/.test(todo.due)) {
    return todo.due
  }
  return scheduleOnceDate(todo.schedule)
}

/** 把有日期的条目挪到 `day` 要改的字段：到期日和单次定时跟着走，时刻不变；没有日期可挪时为 null。 */
export function moveToDay(
  todo: PersonalTodo,
  day: string
): Pick<Partial<PersonalTodo>, "due" | "schedule"> | null {
  const from = effectiveTargetDate(todo)
  if (!from || from === day) return null
  return {
    ...(todo.due ? { due: day } : {}),
    ...(todo.schedule && scheduleOnceDate(todo.schedule) === from
      ? {
          schedule: {
            ...todo.schedule,
            at: day + todo.schedule.at.trim().slice(10),
          },
        }
      : {}),
  }
}

/** 判断条目是否为已启用的周期定时（`daily` / `weekly` / `cron`）。 */
export function isRecurringSchedule(schedule: TodoSchedule | null): boolean {
  return Boolean(schedule && schedule.enabled && schedule.kind !== "once")
}

/**
 * 待办列表的分组：过期的（只在看今天时）、`day` 那天的、没有日期的、重复的。
 * 做完的只留 `day` 那天的，排在后面；`keep` 里的（刚勾掉的）留在原处，点错了能取消。
 * 其他日子的只在日历上看。
 */
export function groupForDay(
  items: readonly PersonalTodo[],
  day: string,
  today: string,
  keep: ReadonlySet<string>
): Record<"overdue" | "day" | "undated" | "recurring", PersonalTodo[]> {
  const date = effectiveTargetDate
  const listed = (item: PersonalTodo) =>
    item.status !== "done" || keep.has(item.id)
  const open = items.filter(listed)
  return {
    overdue:
      day === today
        ? open
            .filter((item) => (date(item) ?? today) < today)
            .sort((a, b) => (date(a) ?? "").localeCompare(date(b) ?? ""))
        : [],
    day: [...open, ...items.filter((item) => !listed(item))].filter(
      (item) => date(item) === day
    ),
    undated: open.filter(
      (item) => !date(item) && !isRecurringSchedule(item.schedule)
    ),
    recurring: open.filter(
      (item) => !date(item) && isRecurringSchedule(item.schedule)
    ),
  }
}

/**
 * 标题或正文里有 `query` 的，做完的排在后面。空串不列。
 * 整串包含，不分大小写。
 */
export function searchTodos(
  items: readonly PersonalTodo[],
  query: string
): PersonalTodo[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const { open, done } = groupAllTodos(items)
  return [...open, ...done].filter((item) =>
    `${item.title}\n${item.markdown}`.toLowerCase().includes(needle)
  )
}

/** 将条目拆分为未完成与已完成两组。 */
export function groupAllTodos(items: readonly PersonalTodo[]): {
  open: PersonalTodo[]
  done: PersonalTodo[]
} {
  return {
    open: items.filter((item) => item.status !== "done"),
    done: items.filter((item) => item.status === "done"),
  }
}

/** 星期标识与顺序映射（与后端 `document.rs` 的 `weekly_matches_day` 保持一致）。 */
export const WEEKDAY_KEYS = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
] as const

export type WeekdayKey = (typeof WEEKDAY_KEYS)[number]

/** 解析 `weekly` 定时字符串（如 `"mon 09:00"`）为 `{ weekday, time }`。 */
export function parseWeeklyAt(at: string): {
  weekday: WeekdayKey
  time: string
} {
  const parts = at.trim().split(/\s+/)
  const rawDay = (parts[0] ?? "").toLowerCase()
  const timeMatch = parts.find((p) => /^\d{1,2}:\d{2}$/.test(p)) ?? "09:00"
  const [hh, mm] = timeMatch.split(":")
  const normalizedTime = `${hh.padStart(2, "0")}:${mm}`

  const dayMap: Record<string, WeekdayKey> = {
    mon: "mon",
    monday: "mon",
    "1": "mon",
    周一: "mon",
    tue: "tue",
    tues: "tue",
    tuesday: "tue",
    "2": "tue",
    周二: "tue",
    wed: "wed",
    wednesday: "wed",
    "3": "wed",
    周三: "wed",
    thu: "thu",
    thur: "thu",
    thursday: "thu",
    "4": "thu",
    周四: "thu",
    fri: "fri",
    friday: "fri",
    "5": "fri",
    周五: "fri",
    sat: "sat",
    saturday: "sat",
    "6": "sat",
    周六: "sat",
    sun: "sun",
    sunday: "sun",
    "0": "sun",
    "7": "sun",
    周日: "sun",
  }

  return {
    weekday: dayMap[rawDay] ?? "mon",
    time: normalizedTime,
  }
}

/** 解析 `once` 定时字符串（如 `"2026-12-16 09:00"` 或 `"2026-12-16T09:00"`）为 `{ date, time }`。 */
export function parseOnceAt(
  at: string,
  fallbackDate: string
): { date: string; time: string } {
  const trimmed = at.trim().replace("T", " ")
  const [datePart, timePart] = trimmed.split(/\s+/)
  const date =
    datePart && /^\d{4}-\d{2}-\d{2}$/.test(datePart) ? datePart : fallbackDate
  const timeMatch = timePart?.match(/^(\d{1,2}):(\d{2})/)
  const time = timeMatch
    ? `${timeMatch[1].padStart(2, "0")}:${timeMatch[2]}`
    : "09:00"
  return { date, time }
}

/** 解析 `daily` 定时字符串（如 `"09:00"`）为规范 `HH:MM`。 */
export function parseDailyAt(at: string): string {
  const match = at.trim().match(/(\d{1,2}):(\d{2})/)
  if (!match) return "09:00"
  return `${match[1].padStart(2, "0")}:${match[2]}`
}
