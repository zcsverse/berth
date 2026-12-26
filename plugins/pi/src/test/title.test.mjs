// 运行：node --test plugins/pi/src/test/title.test.mjs
import assert from "node:assert/strict"
import test from "node:test"

process.env.PATH = "" // 不真的调用 berth
const { default: extension } =
  await import("../../private/extensions/berth-agent-status.ts")

test("终端标题跟着当前会话的主题走", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const handlers = {}
  extension({ on: (event, handler) => (handlers[event] = handler) })
  let entries = []
  let name
  let title
  const ctx = {
    hasUI: true,
    ui: { setTitle: (value) => (title = value) },
    sessionManager: {
      getSessionId: () => "s",
      getSessionFile: () => "f",
      getSessionName: () => name,
      getEntries: () => entries,
    },
  }
  const start = (reason) => handlers.session_start({ reason }, ctx)
  const user = (text) => ({
    type: "message",
    message: { role: "user", content: [{ type: "text", text }] },
  })

  await start("startup")
  title = "π - repo" // Pi 随后写自己的标题
  t.mock.timers.tick(300)
  assert.equal(title, "Pi")
  await handlers.input({ text: "\n修复登录\u0007超时\n第二行" }, ctx)
  assert.equal(title, "修复登录 超时")
  await handlers.input({ text: "继续" }, ctx)
  assert.equal(title, "修复登录 超时")

  entries = [user("另一个会话"), user("后面的话")]
  await start("resume")
  assert.equal(title, "另一个会话")

  name = "自己起的名字"
  await handlers.session_info_changed({ name }, ctx)
  assert.equal(title, "自己起的名字")

  // 切走后旧会话的定时器不再写
  await handlers.session_shutdown({}, ctx)
  title = "x"
  t.mock.timers.tick(5000)
  assert.equal(title, "x")

  entries = []
  name = undefined
  await start("new")
  assert.equal(title, "Pi")
})
