import type { WorkspaceTarget } from "@/lib/agent/berth-group"
import { runtimeBridgeOperation } from "@/lib/runtime-bridge"
import { getTransport } from "@/lib/transport"

/** 后端定时待办触发并拉起终端后推送的事件名。 */
export const TODO_RUN_LAUNCHED_EVENT = "todo://run-launched"

/** 后端定时待办触发后推送的终端载荷。 */
export interface TodoRunLaunchedPayload {
  todoId: string
  title: string
  terminalId: string
  agentId: string
  expert?: string | null
  folderId?: number | null
}

/** 统一待办状态。 */
export type TodoStatus = "open" | "done"

/** 侧栏待办三视角。 */
export type TodoView = "today" | "scheduled" | "all"

/** 定时调度类型。 */
export type TodoScheduleKind = "once" | "daily" | "weekly" | "cron"

/** 最近一次自动执行的状态。 */
export type TodoRunStatus = "running" | "success" | "failed"

/** 定时自动执行配置。 */
export interface TodoSchedule {
  kind: TodoScheduleKind
  /** 单次执行时间（如 `"2026-12-16 09:00"`），或周期时刻/表达式（如 `"09:00"`、`"mon 09:00"`）。 */
  at: string
  enabled: boolean
  /** 指定的 Agent id（与启动栏同源；缺省走默认 Agent）。 */
  agent_id?: string | null
  /** 可选专家 id（与启动栏同源）。 */
  expert?: string | null
  /** 指定的项目群组 ACP 专家成员 id（优先级高于终端 Agent）。 */
  member?: string | null
  /** 可选执行模式扩展字段。 */
  mode?: string | null
  /** 定时归属的执行设备稳定 NodeId（多设备防重）。 */
  device_id?: string | null
  /** 定时归属的执行设备可读名称（展示兜底）。 */
  device_name?: string | null
}

/** 最近一次自动执行记录（由调度器/Agent 回写）。 */
export interface TodoLastRun {
  at: string
  status: TodoRunStatus
  summary?: string | null
  agent_id?: string | null
  expert?: string | null
  member?: string | null
  group_seq?: number | null
  terminal_id?: string | null
}

/** 个人待办条目（与后端 `personal.*` 返回结构一致）。 */
export interface PersonalTodo {
  id: string
  revision?: number
  title: string
  status: TodoStatus
  due: string | null
  schedule: TodoSchedule | null
  last_run: TodoLastRun | null
  project: string | null
  /** 跨设备逻辑运行目录目标（优先于历史 `project` 字段）。 */
  target?: WorkspaceTarget | null
  markdown: string
  document?: string
}

/** `personal.list` 列表响应结构。 */
export interface PersonalTodoList {
  today: string
  view: TodoView
  items: PersonalTodo[]
  readonly?: boolean
  generation?: number
}

/** 本地日期 `YYYY-MM-DD`。 */
export function localDay(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 基于 `YYYY-MM-DD` 偏移指定天数，返回新的 `YYYY-MM-DD`。 */
export function offsetDay(baseYmd: string, days: number): string {
  const [y, m, d] = baseYmd.split("-").map(Number)
  if (!y || !m || !d) return localDay()
  const next = new Date(y, m - 1, d + days)
  return localDay(next)
}

/** 统一调用 `personal.<action>` 后端操作。 */
async function callPersonal<T>(
  action: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  const response = await runtimeBridgeOperation<T>({
    method: `personal.${action}`,
    params: { today: localDay(), ...params },
  })
  if (!response.ok) {
    throw new Error(response.error.message)
  }
  return response.result
}

/** 获取指定视角的待办列表。 */
export function listPersonalTodos(params?: {
  view?: TodoView
  status?: TodoStatus | "all"
  project?: string
  today?: string
}): Promise<PersonalTodoList> {
  return callPersonal<PersonalTodoList>("list", params ?? {})
}

/** 按 id 读取完整待办元数据与 Markdown 正文。 */
export function readPersonalTodo(id: string): Promise<PersonalTodo> {
  return callPersonal<PersonalTodo>("read", { id })
}

/** 创建一条新待办。 */
export function addPersonalTodo(params: {
  title: string
  due?: string
  status?: TodoStatus
  schedule?: TodoSchedule | null
  project?: string
  target?: WorkspaceTarget | null
  markdown?: string
  generation?: number
}): Promise<PersonalTodo> {
  return callPersonal<PersonalTodo>("add", params)
}

/** 局部更新待办字段（后端保留未传入字段及未知 frontmatter 字段）。 */
export function updatePersonalTodo(params: {
  id: string
  revision?: number
  generation?: number
  title?: string
  status?: TodoStatus
  due?: string | null
  schedule?: TodoSchedule | null
  last_run?: TodoLastRun | null
  project?: string | null
  target?: WorkspaceTarget | null
  markdown?: string
}): Promise<PersonalTodo> {
  return callPersonal<PersonalTodo>("update", params)
}

/** 删除一条待办。 */
export function removePersonalTodo(params: {
  id: string
  revision?: number
  generation?: number
}): Promise<{ removed: string }> {
  return callPersonal<{ removed: string }>("remove", params)
}

/** 订阅后端定时待办拉起终端事件。 */
export function subscribeTodoRunLaunched(
  handler: (payload: TodoRunLaunchedPayload) => void
): Promise<() => void> {
  return getTransport().subscribe<TodoRunLaunchedPayload>(
    TODO_RUN_LAUNCHED_EVENT,
    handler
  )
}

/** 侧栏与中间区待办 Tab 之间的轻量内存变更广播，保证编辑与列表瞬时同步。 */
type TodoChangeEvent =
  | { type: "changed"; id?: string }
  | { type: "removed"; id: string }

type TodoChangeListener = (event: TodoChangeEvent) => void

const listeners = new Set<TodoChangeListener>()

export function notifyPersonalTodosChanged(
  event: TodoChangeEvent = { type: "changed" }
): void {
  for (const listener of listeners) {
    try {
      listener(event)
    } catch {
      // 单个监听者异常不影响其他订阅方
    }
  }
}

export function subscribePersonalTodosChanged(
  listener: TodoChangeListener
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
