import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Transport } from "@/lib/transport/types"
import {
  readTimeline,
  recordAction,
  recordError,
  resetTimeline,
  withTimeline,
} from "./timeline"

beforeEach(() => {
  vi.useFakeTimers()
  resetTimeline()
})
afterEach(() => vi.useRealTimers())

const transport = (call: Transport["call"]) =>
  withTimeline({ call, subscribe: async () => () => {}, isDesktop: () => true })

it("命令记名字、成败和耗时，不记参数与出错文字", async () => {
  const lines = transport(async (command) => {
    if (command !== "save_file") return "value" as never
    vi.advanceTimersByTime(40)
    throw { code: "io_error", message: "cannot write /home/kim/secret.md" }
  })
  expect(await lines.call("read_file", { path: "secret.md" })).toBe("value")
  await expect(lines.call("save_file", { content: "secret" })).rejects.toEqual(
    expect.objectContaining({ code: "io_error" })
  )
  await lines.call("runtime_bridge_operation", {
    args: { method: "task.list" },
  })
  await lines.call("content_query_complete", { result: "secret" })
  expect(readTimeline()).toMatchObject([
    { kind: "command", text: "read_file" },
    { kind: "command", text: "save_file", failed: "io_error", ms: 40 },
    { kind: "command", text: "runtime_bridge_operation:task.list" },
  ])
  expect(JSON.stringify(readTimeline())).not.toContain("secret")
})

it("轮询并成一条，挤不掉用户的操作；下一次操作后重新记", async () => {
  const lines = transport(async () => null as never)
  recordAction("click", 'button "Save"')
  for (let n = 0; n < 1000; n++) await lines.call("get_git_head")
  expect(readTimeline()).toMatchObject([
    { kind: "click", text: 'button "Save"' },
    { text: "get_git_head", count: 1000 },
  ])
  recordAction("click", "tab")
  await lines.call("get_git_head")
  expect(readTimeline()).toHaveLength(4)
})

it("没有返回的命令看得到等了多久", async () => {
  void transport(() => new Promise<never>(() => {})).call("open_file")
  vi.advanceTimersByTime(9000)
  expect(readTimeline()).toMatchObject([
    { text: "open_file", pending: true, ms: 9000 },
  ])
})

it("只留最近 10 分钟，条数有上限", () => {
  recordError(new TypeError("old"))
  vi.advanceTimersByTime(11 * 60_000)
  expect(readTimeline()).toEqual([])
  for (let n = 0; n < 1000; n++) recordAction("click", `button ${n}`)
  expect(readTimeline()).toHaveLength(300)
  expect(readTimeline()[299].text).toBe("button 999")
})

it("调用方说好的错误码不算失败，别的照记", async () => {
  const missing = transport(async () => {
    throw { code: "not_found", message: "File does not exist" }
  })
  const options = { expectedError: "not_found" }
  await expect(missing.call("optional", {}, options)).rejects.toBeTruthy()
  await expect(missing.call("needed")).rejects.toBeTruthy()
  const [optional, needed] = readTimeline()
  expect(optional.failed).toBeUndefined()
  expect(needed.failed).toBe("not_found")
})

it("命令带着宿主日志里的编号；合并的留最慢那次", async () => {
  const took = [10, 900, 20]
  let id = 0
  const lines = transport(async (_command, _args, options) => {
    options?.onCall?.(`8118d3a5:${++id}`)
    vi.advanceTimersByTime(took[id - 1])
    return null as never
  })
  for (let n = 0; n < 3; n++) await lines.call("get_git_head")
  expect(readTimeline()).toMatchObject([
    { text: "get_git_head", count: 3, ms: 900, call: "8118d3a5:2" },
  ])
})

it("一直轮询的命令也不带出 10 分钟以前的记录和耗时", async () => {
  let took = 5000
  const lines = transport(async () => {
    vi.advanceTimersByTime(took)
    return null as never
  })
  for (let n = 0; n < 200; n++) {
    await lines.call("get_git_head")
    took = 10
    vi.advanceTimersByTime(10_000)
  }
  const polled = readTimeline()
  expect(polled.length).toBeGreaterThan(0)
  expect(polled.length).toBeLessThanOrEqual(6)
  for (const entry of polled) {
    expect(entry.at).toBeGreaterThanOrEqual(Date.now() - 10 * 60_000 - 10)
    expect(entry.ms).toBe(10)
  }
})
