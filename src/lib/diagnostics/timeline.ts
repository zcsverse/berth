import { extractAppCommandError } from "@/lib/app-error"
import type { CallOptions, Transport } from "@/lib/transport/types"

/**
 * 最近操作的时间线：点了哪个控件、切到哪个标签、调了哪些后端命令、页面报了什么错。
 *
 * 只在这个页面的内存里，`berth doctor` 来问时才交出去；不落盘、不上报。
 * 不记输入框内容、命令参数、文件正文、终端内容。
 */

const KEEP_MS = 10 * 60_000
const MAX_ENTRIES = 300
/** 一条最多合并这么久：否则一直轮询的那条会带着很早以前的开始时间和最长耗时。 */
const MERGE_MS = 2 * 60_000
/** 出错文字与控件名的上限。 */
const MAX_ERROR = 200

export interface TimelineEntry {
  /** 毫秒时间戳；合并过的是第一次。 */
  at: number
  /** 合并过的最后一次。 */
  until?: number
  kind: "click" | "view" | "command" | "error"
  text: string
  /** 只有命令有：耗时（合并过的取最长）。 */
  ms?: number
  /** 这次调用的编号，宿主日志里用的是同一个；合并过的是最慢那次的。 */
  call?: string
  /** 失败的命令：错误码。 */
  failed?: string
  /** 还没有返回的命令。 */
  pending?: true
  /** 合并了几次。 */
  count?: number
}

let entries: TimelineEntry[] = []
/** 结束时间在时限内才算最近；合并过的按开始那次算，不带出更早的记录。 */
const isRecent = (entry: TimelineEntry, now: number) =>
  entry.at + (entry.ms ?? 0) >= now - KEEP_MS

/** 上次操作之后出现过的同类项：轮询和重复报错并进第一条，用户再动一下就重新开始。 */
let merged = new Map<string, TimelineEntry>()
const running = new Set<TimelineEntry>()

function push(entry: TimelineEntry) {
  entries.push(entry)
  const now = Date.now()
  if (entries.length > MAX_ENTRIES || !isRecent(entries[0], now)) {
    entries = entries.filter((item) => isRecent(item, now)).slice(-MAX_ENTRIES)
  }
}

function merge(entry: TimelineEntry) {
  const key = `${entry.kind}\u0000${entry.text}\u0000${entry.failed ?? ""}`
  const first = merged.get(key)
  // 已经被挤出时间线的不能再并进去，否则这一条就丢了。
  if (first && entry.at - first.at < MERGE_MS && entries.includes(first)) {
    first.count = (first.count ?? 1) + 1
    first.until = entry.at
    if (entry.ms !== undefined && entry.ms > (first.ms ?? 0)) {
      first.ms = entry.ms
      first.call = entry.call
    }
    return
  }
  merged.set(key, entry)
  push(entry)
}

/** 用户的一次操作。 */
export function recordAction(kind: "click" | "view", text: string) {
  merged = new Map()
  push({ at: Date.now(), kind, text })
}

export function recordError(error: unknown) {
  const text =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  merge({ at: Date.now(), kind: "error", text: text.slice(0, MAX_ERROR) })
}

/** 最近的时间线，按时间排；没返回的命令也在里面，标 `pending`。 */
export function readTimeline(): TimelineEntry[] {
  const now = Date.now()
  const waiting = [...running].map((entry) => ({
    ...entry,
    ms: now - entry.at,
    pending: true as const,
  }))
  return [...entries.filter((entry) => isRecent(entry, now)), ...waiting].sort(
    (a, b) => a.at - b.at
  )
}

/** 诊断自己用的，记下来只会冲淡真正的操作。 */
const OWN_COMMANDS = new Set([
  "workspace_page_active",
  "content_query_complete",
])

/** `runtime_bridge_operation` 一个命令承载多个方法，按方法分开记。 */
export function commandName(
  command: string,
  args?: Record<string, unknown>
): string {
  if (command !== "runtime_bridge_operation") return command
  const method = (args?.args as { method?: unknown } | undefined)?.method
  return typeof method === "string" ? `${command}:${method}` : command
}

async function track<T>(
  text: string,
  run: (onCall: (id: string) => void) => Promise<T>,
  options?: CallOptions
): Promise<T> {
  const entry: TimelineEntry = { at: Date.now(), kind: "command", text }
  const finish = (failed?: string) => {
    running.delete(entry)
    entry.ms = Date.now() - entry.at
    if (failed) entry.failed = failed
    merge(entry)
  }
  running.add(entry)
  try {
    const value = await run((id) => {
      entry.call = id
    })
    finish()
    return value
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      // 页面自己不要结果了，不是失败。
      running.delete(entry)
      throw error
    }
    // 只留错误码：错误文字里可能带路径和参数，详情在宿主日志里。
    const code =
      extractAppCommandError(error)?.code ??
      (error instanceof Error ? error.name : "error")
    finish(code === options?.expectedError ? undefined : code)
    throw error
  }
}

/** 后端命令的唯一记录处：所有调用（含发给其他设备的）都经过这一层。 */
export function withTimeline(base: Transport): Transport {
  return {
    ...base,
    call(command, args, options) {
      if (OWN_COMMANDS.has(command))
        return base.call<never>(command, args, options)
      return track(
        commandName(command, args),
        (onCall) => base.call<never>(command, args, { ...options, onCall }),
        options
      )
    },
    callRaw:
      base.callRaw &&
      ((command, body, headers) =>
        track(command, () => base.callRaw!(command, body, headers))),
  }
}

/** 仅供测试。 */
export function resetTimeline() {
  entries = []
  merged = new Map()
  running.clear()
}
