"use strict"

const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const test = require("node:test")
const { setTimeout: sleep } = require("node:timers/promises")
const { retryFailedDevPage } = require("./dev-page-retry.cjs")

test("开发版窗口停在 404 时重新打开，正常后不再重来", async () => {
  const win = new EventEmitter()
  const loaded = []
  win.webContents = new EventEmitter()
  win.isDestroyed = () => false
  win.loadURL = async (url) => void loaded.push(url)
  retryFailedDevPage(win, "http://dev/", 10)

  win.webContents.emit("did-navigate", {}, "http://dev/workspace", 404)
  await sleep(40)
  assert.deepEqual(loaded, ["http://dev/"])

  // 自己已经恢复（或正常打开）就不再重来
  win.webContents.emit("did-navigate", {}, "http://dev/workspace", 404)
  win.webContents.emit("did-navigate", {}, "http://dev/workspace", 200)
  await sleep(40)
  assert.equal(loaded.length, 1)
})
