"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const { createLeaveGuard } = require("./leave-guard.cjs")

function setup({ probe = async () => true, answer = 1 } = {}) {
  const wc = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isCrashed: () => false,
    executeJavaScript: probe,
  })
  const win = { webContents: wc, isDestroyed: () => false }
  const state = { asked: 0, shown: 0, answer, cancelled: 0 }
  const guard = createLeaveGuard({
    getWindow: () => win,
    showWindow: () => (state.shown += 1),
    dialog: {
      showMessageBoxSync: () => {
        state.asked += 1
        return state.answer
      },
    },
    getLocale: () => "zh-CN",
    probeTimeoutMs: 20,
  })
  guard.attach(win, { onCancel: () => (state.cancelled += 1) })
  const unload = () => {
    let allowed = false
    wc.emit("will-prevent-unload", { preventDefault: () => (allowed = true) })
    return allowed
  }
  return { guard, state, wc, unload }
}

test("没有未保存内容直接放行；页面卡死或报错也不挡退出", async () => {
  for (const probe of [
    async () => false,
    () => new Promise(() => {}),
    async () => {
      throw new Error("gone")
    },
  ]) {
    const { guard, state } = setup({ probe })
    assert.equal(await guard.confirmLeave(), true)
    assert.equal(state.asked, 0)
  }
})

test("取消则不离开，下次仍会问", async () => {
  const { guard, state } = setup({ answer: 0 })
  assert.equal(await guard.confirmLeave(), false)
  assert.equal(await guard.confirmLeave(), false)
  assert.equal(state.asked, 2)
  assert.equal(state.shown, 2, "藏在托盘里也要先亮出窗口")
})

test("确认一次后真正卸载不再问；重载出新页面后重新问", async () => {
  const { guard, state, wc, unload } = setup()
  assert.equal(await guard.confirmLeave(), true)
  assert.equal(unload(), true)
  assert.equal(await guard.confirmLeave(), true)
  assert.equal(state.asked, 1)
  wc.emit("did-navigate")
  assert.equal(await guard.confirmLeave(), true)
  assert.equal(state.asked, 2)
})

test("没先确认的卸载（直接关窗）由 will-prevent-unload 接住", () => {
  const leave = setup()
  assert.equal(leave.unload(), true)
  assert.equal(leave.state.asked, 1)
  const stay = setup({ answer: 0 })
  assert.equal(stay.unload(), false)
  assert.equal(stay.state.cancelled, 1)
})
