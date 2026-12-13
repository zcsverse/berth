"use client"

/**
 * 原生子 WebView（浏览器 Tab）盖在主界面之上，任何 DOM 层级都压不过它。
 * 本模块是「原生视图何时必须让位」的唯一判断：主界面有浮层（传了目标视口矩形时仅在相交时），或正在拖动。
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

export type OcclusionRect = Pick<
  DOMRectReadOnly,
  "left" | "top" | "right" | "bottom" | "width" | "height"
>

export type GetTargetRect = () => OcclusionRect | null

export interface NativeOcclusionOptions {
  getTargetRect?: GetTargetRect
}

type Listener = (occluded: boolean) => void

interface SubscriberEntry {
  listener: Listener
  getTargetRect?: GetTargetRect
  lastValue: boolean
}

const subscribers = new Set<SubscriberEntry>()
let dragging = false
let stop: (() => void) | null = null

/** 判断两个矩形是否存在真实面积交集（宽高均须大于 0）。 */
export function rectsIntersect(a: OcclusionRect, b: OcclusionRect): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) {
    return false
  }
  return (
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  )
}

function isElementVisible(el: Element): boolean {
  if (el instanceof HTMLElement && el.hidden) return false
  if (el.getAttribute("aria-hidden") === "true") return false
  const style = window.getComputedStyle(el)
  return (
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    style.opacity !== "0"
  )
}

function compute(getTargetRect?: GetTargetRect): boolean {
  if (dragging) return true
  if (!getTargetRect) {
    return document.querySelector(OCCLUDER_SELECTOR) !== null
  }
  const target = getTargetRect()
  if (!target || target.width <= 0 || target.height <= 0) {
    return false
  }
  const occluders = document.querySelectorAll(OCCLUDER_SELECTOR)
  for (const el of occluders) {
    if (!isElementVisible(el)) continue
    if (rectsIntersect(el.getBoundingClientRect(), target)) {
      return true
    }
  }
  return false
}

function update(): void {
  for (const entry of [...subscribers]) {
    const next = compute(entry.getTargetRect)
    if (next === entry.lastValue) continue
    entry.lastValue = next
    entry.listener(next)
  }
}

function start(): () => void {
  const observer = new MutationObserver(update)
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "open",
      "data-state",
      "role",
      "style",
      "class",
      "hidden",
      "aria-hidden",
      NATIVE_OCCLUDER_ATTR,
    ],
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
  const onLayoutChange = () => update()
  window.addEventListener("dragstart", onDragStart)
  window.addEventListener("resize", onLayoutChange)
  for (const type of DRAG_END_EVENTS) {
    window.addEventListener(type, onDragEnd, true)
  }
  return () => {
    observer.disconnect()
    window.removeEventListener("dragstart", onDragStart)
    window.removeEventListener("resize", onLayoutChange)
    for (const type of DRAG_END_EVENTS) {
      window.removeEventListener(type, onDragEnd, true)
    }
  }
}

/**
 * 订阅「原生视图是否必须让位」。订阅时立即回调一次当前值，之后只在变化时回调。
 * 可选传入 `getTargetRect`（或 `{ getTargetRect }`）按视口矩形相交精准让位；不传则退回全局浮层检测。
 * 所有订阅者共用一个监听，最后一个退订时拆掉。
 */
export function subscribeNativeOcclusion(
  listener: Listener,
  options?: NativeOcclusionOptions | GetTargetRect
): () => void {
  const getTargetRect =
    typeof options === "function" ? options : options?.getTargetRect
  if (!stop) {
    dragging = false
    stop = start()
  }
  const initial = compute(getTargetRect)
  const entry: SubscriberEntry = {
    listener,
    getTargetRect,
    lastValue: initial,
  }
  subscribers.add(entry)
  listener(initial)
  return () => {
    subscribers.delete(entry)
    if (subscribers.size === 0 && stop) {
      stop()
      stop = null
    }
  }
}
