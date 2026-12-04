import { describe, expect, it, vi } from "vitest"
import { bindCtrlWheelZoom } from "./file-viewer-runtime"

function dispatchWheel(el: HTMLElement, init: WheelEventInit): WheelEvent {
  const event = new WheelEvent("wheel", { cancelable: true, ...init })
  el.dispatchEvent(event)
  return event
}

describe("bindCtrlWheelZoom", () => {
  it("ignores normal wheel events without ctrl/meta", () => {
    const el = document.createElement("div")
    const onZoom = vi.fn()
    const unbind = bindCtrlWheelZoom(el, onZoom)

    const event = dispatchWheel(el, { deltaY: -120 })
    expect(event.defaultPrevented).toBe(false)
    expect(onZoom).not.toHaveBeenCalled()

    unbind()
  })

  it("steps once per mouse wheel notch with ctrl or meta and prevents default", () => {
    const el = document.createElement("div")
    const onZoom = vi.fn()
    const unbind = bindCtrlWheelZoom(el, onZoom)

    const zoomIn = dispatchWheel(el, { ctrlKey: true, deltaY: -120 })
    expect(zoomIn.defaultPrevented).toBe(true)
    expect(onZoom).toHaveBeenCalledTimes(1)
    expect(onZoom).toHaveBeenLastCalledWith("in")

    const zoomOut = dispatchWheel(el, { metaKey: true, deltaY: 100 })
    expect(zoomOut.defaultPrevented).toBe(true)
    expect(onZoom).toHaveBeenCalledTimes(2)
    expect(onZoom).toHaveBeenLastCalledWith("out")

    unbind()
  })

  it("accumulates fine trackpad pinch deltas until threshold and resets on direction flip", () => {
    const el = document.createElement("div")
    const onZoom = vi.fn()
    const unbind = bindCtrlWheelZoom(el, onZoom)

    for (let i = 0; i < 3; i += 1) {
      const event = dispatchWheel(el, { ctrlKey: true, deltaY: -10 })
      expect(event.defaultPrevented).toBe(true)
    }
    expect(onZoom).not.toHaveBeenCalled()

    // 反向滚动清空前面积累，不误触发放大
    dispatchWheel(el, { ctrlKey: true, deltaY: 20 })
    expect(onZoom).not.toHaveBeenCalled()

    // 同向攒满 40 后触发一次缩小
    dispatchWheel(el, { ctrlKey: true, deltaY: 25 })
    expect(onZoom).toHaveBeenCalledTimes(1)
    expect(onZoom).toHaveBeenLastCalledWith("out")

    // deltaY === 0 拦截默认缩放但不触发回调
    const zero = dispatchWheel(el, { ctrlKey: true, deltaY: 0 })
    expect(zero.defaultPrevented).toBe(true)
    expect(onZoom).toHaveBeenCalledTimes(1)

    unbind()
  })
})
