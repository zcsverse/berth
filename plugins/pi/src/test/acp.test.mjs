// 运行：node --test plugins/pi/src/test/acp.test.mjs
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"
import { fileURLToPath } from "node:url"

const adapter = fileURLToPath(
  new URL("../../private/acp/pi-acp.mjs", import.meta.url)
)

// 假 pi（RPC 模式）：收到提示先发通知与重试状态，再回答。
const FAKE_PI = `#!${process.execPath}
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n")
const notify = (id, message, notifyType) =>
  send({ type: "extension_ui_request", id, method: "notify", message, notifyType })
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, type } = JSON.parse(line)
  if (type === "extension_ui_response") return
  send({ type: "response", id, command: type, success: true, data: { sessionId: "s", sessionFile: "/tmp/s", models: [{ id: "m", provider: "p", name: "m" }], messages: [], commands: [], levels: ["off"], thinkingLevel: "off" } })
  if (type !== "prompt") return
  send({ type: "agent_start" })
  notify("n1", "MCP: 2 servers connected", "info")
  send({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000 })
  send({ type: "auto_retry_end", success: false })
  notify("n2", "请求失败", "error")
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "你好" } })
  send({ type: "agent_end", messages: [] })
  send({ type: "agent_settled" })
})
`

test("状态提示不混进回答，错误单独标出", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-acp-"))
  const pi = join(dir, "pi.cjs")
  writeFileSync(pi, FAKE_PI, { mode: 0o755 })
  // launch.js 也这样关掉启动横幅
  writeFileSync(join(dir, "settings.json"), '{"quietStartup":true}')
  const child = spawn(process.execPath, [adapter], {
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      PI_CODING_AGENT_DIR: dir,
      PI_ACP_PI_COMMAND: pi,
    },
    stdio: ["pipe", "pipe", "inherit"],
  })
  t.after(() => {
    child.kill()
    rmSync(dir, { recursive: true, force: true })
  })
  const waiting = new Map()
  let answer = ""
  const errors = []
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line)
    if (message.method === "session/update") {
      const { update } = message.params
      if (update.sessionUpdate !== "agent_message_chunk") return
      if (update._meta?.berth?.error) errors.push(update.content.text)
      else answer += update.content.text
    } else waiting.get(message.id)?.(message)
  })
  let id = 0
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, ({ result, error }) =>
        error ? reject(new Error(JSON.stringify(error))) : resolve(result)
      )
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
      )
    })
  await call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const { sessionId } = await call("session/new", { cwd: dir, mcpServers: [] })
  await call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "hi" }],
  })
  assert.equal(answer, "你好")
  assert.deepEqual(errors, ["请求失败"])
})
