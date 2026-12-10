"use client"

/**
 * 原生子 WebView（浏览器 Tab）盖在主界面之上，任何 DOM 层级都压不过它。
 * 本模块是「原生视图何时必须让位」的唯一判断：主界面有浮层，或正在拖动。
 *
 * 浮层约定：带标准 role（dialog / alertdialog / menu / listbox）或是 Radix popover 的自动算；
 * 其他自绘、会盖到内容区的元素加 `data-native-occluder`。tooltip 不算（悬停即现，让位会闪）。
 *
 * 不覆盖：系统文件管理器拖进来的文件、取消 HTML5 拖动改走系统拖动的文件，
 * 它们从系统层直接落到原生视图上，前端拿不到开始信号，落在网页上就由网页处理。
 */

export const NATIVE_OCCLUDER_ATTR = "data-native-occluder"

const OCCLUDER_SELECTOR = [
  "[role='dialog']",
  "[role='alertdialog']",
  "[role='menu']",
  "[role='listbox']",
  "[data-slot='popover-content']",
  "dialog[open]",
  `[${NATIVE_OCCLUDER_ATTR}]`,
].join(",")

// HTML5 拖动结束的信号：正常是 dragend / drop；拖动期间浏览器不派发指针事件，
// 所以之后的任何指针事件都说明拖动已结束（兜住 dragend 丢失，不让原生视图卡在隐藏）。
const DRAG_END_EVENTS = ["dragend", "drop", "pointermove", "pointerdown"]

type Listener = (occluded: boolean) => void

const listeners = new Set<Listener>()
let occluded = false
let dragging = false
let stop: (() => void) | null = null

function compute(): boolean {
  return dragging || document.querySelector(OCCLUDER_SELECTOR) !== null
}

function update(): void {
  const next = compute()
  if (next === occluded) return
  occluded = next
  for (const listener of [...listeners]) listener(next)
}

function start(): () => void {
  const observer = new MutationObserver(update)
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["open", "data-state", "role", NATIVE_OCCLUDER_ATTR],
  })
  // 冒泡阶段监听，拖动源的处理器已跑完：它取消了 HTML5 拖动就不会有结束事件，不算拖动
  const onDragStart = (event: DragEvent) => {
    if (event.defaultPrevented) return
    dragging = true
    update()
  }
  const onDragEnd = () => {
    if (!dragging) return
    dragging = false
    update()
  }
  window.addEventListener("dragstart", onDragStart)
  for (const type of DRAG_END_EVENTS) {
    window.addEventListener(type, onDragEnd, true)
  }
  return () => {
    observer.disconnect()
    window.removeEventListener("dragstart", onDragStart)
    for (const type of DRAG_END_EVENTS) {
      window.removeEventListener(type, onDragEnd, true)
    }
  }
}

/**
 * 订阅「原生视图是否必须让位」。订阅时立即回调一次当前值，之后只在变化时回调。
 * 所有订阅者共用一个监听，最后一个退订时拆掉。
 */
export function subscribeNativeOcclusion(listener: Listener): () => void {
  if (!stop) {
    dragging = false
    occluded = compute()
    stop = start()
  }
  listeners.add(listener)
  listener(occluded)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && stop) {
      stop()
      stop = null
    }
  }
}
