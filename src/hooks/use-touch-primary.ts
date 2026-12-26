"use client"

import { useSyncExternalStore } from "react"

const TOUCH_PRIMARY_QUERY = "(pointer: coarse)"

const query = () =>
  typeof window === "undefined"
    ? undefined
    : window.matchMedia?.(TOUCH_PRIMARY_QUERY)

/** 主要输入是不是手指（手机、平板）；按输入设备判断，与窗口宽窄无关。 */
export function isTouchPrimary(): boolean {
  return query()?.matches ?? false
}

function subscribe(onChange: () => void) {
  const mql = query()
  mql?.addEventListener?.("change", onChange)
  return () => mql?.removeEventListener?.("change", onChange)
}

export function useTouchPrimary(): boolean {
  return useSyncExternalStore(subscribe, isTouchPrimary, () => false)
}
