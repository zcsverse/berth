import type { PersonalTodo, TodoSchedule } from "./personal-todos"

/** 「计划中」视角的分组结构：已过期 → 具体日期分组 → 周期定时。 */
export interface ScheduledGroups {
  overdue: PersonalTodo[]
  byDate: Array<{ date: string; items: PersonalTodo[] }>
  recurring: PersonalTodo[]
}

/** 「全部」视角的分组结构：未完成 + 已完成。 */
export interface AllGroups {
  open: PersonalTodo[]
  done: PersonalTodo[]
}

/** 提取单次定时中的 `YYYY-MM-DD` 日期前缀（如 `"2026-12-16 09:00"` -> `"2026-12-16"`）。 */
export function scheduleOnceDate(schedule: TodoSchedule | null): string | null {
  if (!schedule || !schedule.enabled || schedule.kind !== "once") return null
  const prefix = schedule.at.trim().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(prefix) ? prefix : null
}

/** 判断条目的有效目标日期（优先 `due`，其次已启用的单次定时日期）。 */
function effectiveTargetDate(todo: PersonalTodo): string | null {
  if (todo.due && /^\d{4}-\d{2}-\d{2}$/.test(todo.due)) {
    return todo.due
  }
  return scheduleOnceDate(todo.schedule)
}

/** 判断条目是否为已启用的周期定时（`daily` / `weekly` / `cron`）。 */
export function isRecurringSchedule(schedule: TodoSchedule | null): boolean {
  return Boolean(schedule && schedule.enabled && schedule.kind !== "once")
}

/**
 * 将「计划中」视角的未完成条目按「已过期 / 具体日期 / 周期定时」分组。
 * - 若条目存在具体目标日期（`due` 或单次定时日期）：
 *   - `< today` 归入 `overdue`
 *   - `>= today` 按日期升序归入 `byDate`
 * - 无具体目标日期但启用了周期定时（`daily` / `weekly` / `cron`）：归入 `recurring`
 */
export function groupScheduledTodos(
  items: readonly PersonalTodo[],
  today: string
): ScheduledGroups {
  const overdue: PersonalTodo[] = []
  const dateMap = new Map<string, PersonalTodo[]>()
  const recurring: PersonalTodo[] = []

  for (const item of items) {
    if (item.status !== "open") continue
    const targetDate = effectiveTargetDate(item)
    if (targetDate) {
      if (targetDate < today) {
        overdue.push(item)
      } else {
        const bucket = dateMap.get(targetDate)
        if (bucket) bucket.push(item)
        else dateMap.set(targetDate, [item])
      }
      continue
    }
    if (isRecurringSchedule(item.schedule)) {
      recurring.push(item)
    }
  }

  overdue.sort((a, b) =>
    (effectiveTargetDate(a) ?? "").localeCompare(effectiveTargetDate(b) ?? "")
  )

  const byDate = Array.from(dateMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, list]) => ({ date, items: list }))

  return { overdue, byDate, recurring }
}

/** 将「全部」视角的条目拆分为未完成与已完成两组。 */
export function groupAllTodos(items: readonly PersonalTodo[]): AllGroups {
  const open: PersonalTodo[] = []
  const done: PersonalTodo[] = []
  for (const item of items) {
    if (item.status === "done") done.push(item)
    else open.push(item)
  }
  return { open, done }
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
