import { afterEach, describe, expect, it, vi } from "vitest"
import {
  NATIVE_OCCLUDER_ATTR,
  subscribeNativeOcclusion,
} from "./native-occlusion"

// MutationObserver 回调在微任务里
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

const unsubscribers: Array<() => void> = []
function subscribe() {
  const listener = vi.fn()
  unsubscribers.push(subscribeNativeOcclusion(listener))
  return listener
}

afterEach(() => {
  for (const off of unsubscribers.splice(0)) off()
  document.body.innerHTML = ""
})

describe("subscribeNativeOcclusion", () => {
  it("订阅时回调当前值，浮层出现与消失各回调一次", async () => {
    const listener = subscribe()
    expect(listener).toHaveBeenLastCalledWith(false)

    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    document.body.appendChild(dialog)
    await flush()
    expect(listener).toHaveBeenLastCalledWith(true)

    dialog.remove()
    await flush()
    expect(listener).toHaveBeenLastCalledWith(false)
    expect(listener).toHaveBeenCalledTimes(3)
  })

  it("已有浮层时订阅立即得到 true", () => {
    const menu = document.createElement("div")
    menu.setAttribute("role", "menu")
    document.body.appendChild(menu)
    expect(subscribe()).toHaveBeenLastCalledWith(true)
  })

  it("自绘元素加标记属性也算浮层", async () => {
    const listener = subscribe()
    const ghost = document.createElement("div")
    ghost.setAttribute(NATIVE_OCCLUDER_ATTR, "")
    document.body.appendChild(ghost)
    await flush()
    expect(listener).toHaveBeenLastCalledWith(true)
  })

  it("HTML5 拖动期间让位，dragend 后恢复", () => {
    const listener = subscribe()
    window.dispatchEvent(new Event("dragstart"))
    expect(listener).toHaveBeenLastCalledWith(true)
    window.dispatchEvent(new Event("dragend"))
    expect(listener).toHaveBeenLastCalledWith(false)
  })

  it("dragend 丢失时，之后的指针事件结束拖动", () => {
    const listener = subscribe()
    window.dispatchEvent(new Event("dragstart"))
    window.dispatchEvent(new Event("pointermove"))
    expect(listener).toHaveBeenLastCalledWith(false)
  })

  it("拖动源取消了 HTML5 拖动（改走系统拖动）不算拖动", () => {
    const listener = subscribe()
    const source = document.createElement("div")
    document.body.appendChild(source)
    source.addEventListener("dragstart", (event) => event.preventDefault())
    source.dispatchEvent(
      new Event("dragstart", { bubbles: true, cancelable: true })
    )
    expect(listener).toHaveBeenLastCalledWith(false)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("多个订阅者共用监听，最后一个退订后不再回调", async () => {
    const a = vi.fn()
    const b = vi.fn()
    const offA = subscribeNativeOcclusion(a)
    const offB = subscribeNativeOcclusion(b)
    window.dispatchEvent(new Event("dragstart"))
    expect(a).toHaveBeenLastCalledWith(true)
    expect(b).toHaveBeenLastCalledWith(true)
    offA()
    offB()

    window.dispatchEvent(new Event("dragend"))
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    document.body.appendChild(dialog)
    await flush()
    expect(a).toHaveBeenCalledTimes(2)
    expect(b).toHaveBeenCalledTimes(2)

    // 重新订阅从干净状态开始：拖动标记不残留，只看当前 DOM
    expect(subscribe()).toHaveBeenLastCalledWith(true)
    dialog.remove()
  })
})
