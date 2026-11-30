// @ts-check
// 待办的纯逻辑（api.js 用）：一条待办要么一次性（`done` 记完成那天），要么每天打卡（`log` 记打过卡的日子）。
// 日期一律是本地日期字符串 `YYYY-MM-DD`，可以直接比较大小。

/**
 * @typedef {{
 *   id: string
 *   title: string
 *   repeat: "none" | "daily"
 *   due: string | null
 *   done: string | null
 *   log: string[]
 *   created: string
 * }} Todo
 */

/** 本地日期 `YYYY-MM-DD`。 @param {Date} [date] */
export function dayOf(date = new Date()) {
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** @param {string} day @param {number} delta */
function shift(day, delta) {
  const [y, m, d] = day.split("-").map(Number)
  return dayOf(new Date(y, m - 1, d + delta))
}

/** @param {Todo} todo @param {string} day */
export function isDone(todo, day) {
  return todo.repeat === "daily" ? todo.log.includes(day) : todo.done !== null
}

/**
 * 连续打卡天数：从今天（今天还没打就从昨天）往回数。
 * @param {Todo} todo @param {string} today
 */
export function streak(todo, today) {
  const days = new Set(todo.log)
  let day = days.has(today) ? today : shift(today, -1)
  let count = 0
  while (days.has(day)) {
    count += 1
    day = shift(day, -1)
  }
  return count
}

/**
 * 「今天」：每天打卡的、没完成且到期（或没设日期）的，加上今天刚完成的（勾掉后当天仍留在列表里）。
 * @param {Todo[]} todos @param {string} today
 */
export function todayList(todos, today) {
  return todos.filter((todo) =>
    todo.repeat === "daily"
      ? true
      : todo.done === null
        ? !todo.due || todo.due <= today
        : todo.done === today
  )
}

/** 「计划」：以后才到期、还没完成的一次性待办，按日期排。 @param {Todo[]} todos @param {string} today */
export function plannedList(todos, today) {
  return todos
    .filter((todo) => todo.done === null && todo.due && todo.due > today)
    .sort((a, b) => String(a.due).localeCompare(String(b.due)))
}

/**
 * @param {Todo[]} todos
 * @param {{ title: string, repeat?: string, due?: string | null }} input
 * @param {string} today
 * @returns {Todo}
 */
export function makeTodo(todos, input, today) {
  const title = String(input.title ?? "").trim()
  if (!title) throw new Error("title is required")
  const ids = new Set(todos.map((todo) => todo.id))
  let id = Date.now().toString(36)
  while (ids.has(id)) id += "x"
  return {
    id,
    title,
    repeat: input.repeat === "daily" ? "daily" : "none",
    due: input.due || null,
    done: null,
    log: [],
    created: today,
  }
}

/** 勾选 / 取消：打卡类切换当天的记录，一次性的切换完成日。 @param {Todo} todo @param {string} day @returns {Todo} */
export function toggle(todo, day) {
  if (todo.repeat === "daily") {
    const log = todo.log.includes(day)
      ? todo.log.filter((item) => item !== day)
      : [...todo.log, day].sort()
    return { ...todo, log }
  }
  return { ...todo, done: todo.done === null ? day : null }
}
