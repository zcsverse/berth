import { afterEach, describe, expect, it, vi } from "vitest"
import {
  NATIVE_OCCLUDER_ATTR,
  rectsIntersect,
  subscribeNativeOcclusion,
  type OcclusionRect,
} from "./native-occlusion"

// MutationObserver 回调在微任务里
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function makeRect(
  left: number,
  top: number,
  width: number,
  height: number
): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

const unsubscribers: Array<() => void> = []
function subscribe(getTargetRect?: () => OcclusionRect | null) {
  const listener = vi.fn()
  unsubscribers.push(
    getTargetRect
      ? subscribeNativeOcclusion(listener, { getTargetRect })
      : subscribeNativeOcclusion(listener)
  )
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

  it("rectsIntersect 正确判断相交与零尺寸边界", () => {
    const target = makeRect(200, 100, 600, 500)
    expect(rectsIntersect(makeRect(0, 0, 200, 100), target)).toBe(false)
    expect(rectsIntersect(makeRect(150, 80, 100, 100), target)).toBe(true)
    expect(rectsIntersect(makeRect(300, 200, 0, 100), target)).toBe(false)
    expect(rectsIntersect(makeRect(300, 200, 100, 0), target)).toBe(false)
  })

  it("传入 getTargetRect 时，无浮层返回 false", () => {
    const listener = subscribe(() => makeRect(200, 100, 600, 500))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenLastCalledWith(false)
  })

  it("传入 getTargetRect 时，浮层与视口不重叠不让位", async () => {
    const listener = subscribe(() => makeRect(300, 100, 600, 500))
    expect(listener).toHaveBeenLastCalledWith(false)

    // 侧边栏菜单：位于 [0, 0, 240, 300]，与视口 [300, 100, 900, 600] 不相交
    const sidebarMenu = document.createElement("div")
    sidebarMenu.setAttribute("role", "menu")
    sidebarMenu.getBoundingClientRect = () => makeRect(0, 0, 240, 300)
    document.body.appendChild(sidebarMenu)
    await flush()

    expect(listener).toHaveBeenLastCalledWith(false)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("传入 getTargetRect 时，浮层与视口重叠才让位，移出或隐藏后恢复", async () => {
    const listener = subscribe(() => makeRect(300, 100, 600, 500))
    expect(listener).toHaveBeenLastCalledWith(false)

    const popover = document.createElement("div")
    popover.setAttribute("data-slot", "popover-content")
    popover.getBoundingClientRect = () => makeRect(250, 150, 200, 120)
    document.body.appendChild(popover)
    await flush()
    expect(listener).toHaveBeenLastCalledWith(true)

    // 不可见浮层（display: none）不触发让位
    popover.style.display = "none"
    await flush()
    expect(listener).toHaveBeenLastCalledWith(false)

    popover.style.display = "block"
    await flush()
    expect(listener).toHaveBeenLastCalledWith(true)

    popover.remove()
    await flush()
    expect(listener).toHaveBeenLastCalledWith(false)
  })

  it("传入 getTargetRect 时，拖拽中即使无浮层也必须让位", () => {
    const listener = subscribe(() => makeRect(300, 100, 600, 500))
    expect(listener).toHaveBeenLastCalledWith(false)

    window.dispatchEvent(new Event("dragstart"))
    expect(listener).toHaveBeenLastCalledWith(true)

    window.dispatchEvent(new Event("dragend"))
    expect(listener).toHaveBeenLastCalledWith(false)
  })
})
