"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { createRendererLog } = require("./renderer-log.cjs")

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "renderer-log-"))
}

async function flush(log) {
  // close 后 end 回调完成再读文件
  log.close()
  await new Promise((r) => setTimeout(r, 20))
}

test("只落盘 warning/error，按 UTC 日期分文件，宿主未就绪时丢弃", async () => {
  const dir = tmpDir()
  let current = ""
  let at = new Date("2026-12-17T23:59:00Z")
  const log = createRendererLog({ getDir: () => current, now: () => at })

  log.write({ level: "error", message: "before host" })
  current = dir
  log.write({ level: "info", message: "skip" })
  log.write({ level: "debug", message: "skip" })
  log.write({
    level: "warning",
    message: "w1",
    sourceId: "berth-app://app/x.js",
    lineNumber: 7,
  })
  at = new Date("2026-12-18T00:00:01Z")
  log.write({ level: "error", message: "e1" })
  await flush(log)

  const day1 = fs.readFileSync(
    path.join(dir, "renderer.2026-12-17.log"),
    "utf8"
  )
  const day2 = fs.readFileSync(
    path.join(dir, "renderer.2026-12-18.log"),
    "utf8"
  )
  assert.equal(
    day1,
    "2026-12-17T23:59:00.000Z WARNING w1 (berth-app://app/x.js:7)\n"
  )
  assert.equal(day2, "2026-12-18T00:00:01.000Z ERROR e1\n")
})

test("只保留最新 keep 个 renderer 日志，不碰宿主日志", async () => {
  const dir = tmpDir()
  for (const d of ["01", "02", "03"]) {
    fs.writeFileSync(path.join(dir, `renderer.2026-12-${d}.log`), "")
  }
  fs.writeFileSync(path.join(dir, "berth.2026-12-01.log"), "")
  const log = createRendererLog({
    getDir: () => dir,
    keep: 2,
    now: () => new Date("2026-12-04T00:00:00Z"),
  })
  log.write({ level: "error", message: "x" })
  await flush(log)
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    "berth.2026-12-01.log",
    "renderer.2026-12-03.log",
    "renderer.2026-12-04.log",
  ])
})
