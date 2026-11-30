// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// Berth 侧栏「待办 · 今天」经宿主调用，Agent 经 `berth tools call todos ui/api.js` 调用：
// 待办存在插件数据（`berth.storage` 的 `todos` 键），属于用户个人，不分项目。
// ponytail: 读-改-写没有锁，侧栏与 Agent 同一瞬间写会丢一次改动；真遇到再加文件锁。

import {
  dayOf,
  makeTodo,
  plannedList,
  streak,
  todayList,
  toggle,
} from "./todos.js"

const KEY = "todos"

/** @returns {Promise<import("./todos.js").Todo[]>} */
async function load() {
  return (await berth.storage.get(KEY)) ?? []
}

/** @param {any} input */
export default async function (input) {
  // 侧栏传本地日期；Agent 调用时不传，按脚本所在机器的日期。
  const today = input?.today || dayOf()
  const todos = await load()
  const at = todos.findIndex((todo) => todo.id === input?.id)
  const found = () => {
    if (at < 0) throw new Error(`todo not found: ${input?.id}`)
    return todos[at]
  }
  switch (input?.action) {
    case "list": {
      // 「今天」与「计划」由这里算好，侧栏只负责显示。
      const withStreak = (/** @type {import("./todos.js").Todo} */ todo) => ({
        ...todo,
        streak: todo.repeat === "daily" ? streak(todo, today) : 0,
      })
      return {
        today,
        todos,
        todayItems: todayList(todos, today).map(withStreak),
        planned: plannedList(todos, today),
      }
    }
    case "add": {
      const todo = makeTodo(todos, input, today)
      await berth.storage.set(KEY, [...todos, todo])
      return todo
    }
    case "toggle": {
      const todo = toggle(found(), input.day || today)
      todos[at] = todo
      await berth.storage.set(KEY, todos)
      return todo
    }
    case "update": {
      const todo = { ...found() }
      if (typeof input.title === "string" && input.title.trim())
        todo.title = input.title.trim()
      if ("due" in input) todo.due = input.due || null
      if ("repeat" in input)
        todo.repeat = input.repeat === "daily" ? "daily" : "none"
      todos[at] = todo
      await berth.storage.set(KEY, todos)
      return todo
    }
    case "remove":
      found()
      await berth.storage.set(
        KEY,
        todos.filter((todo) => todo.id !== input.id)
      )
      return { removed: input.id }
    default:
      throw new Error(`unknown action: ${input?.action}`)
  }
}
