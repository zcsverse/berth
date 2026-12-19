"use client"

import { useEffect } from "react"
import { useAppUiStore } from "@/stores/app-ui-store"

/** 可见高度比同宽度下见过的最高值矮这么多，就当软键盘弹出（地址栏伸缩只有几十像素）。 */
const KEYBOARD_MIN_HEIGHT = 120

/** 会弹软键盘的元素（xterm 的输入也是 textarea）。 */
function isTextInput(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.matches("input, textarea"))
  )
}

/**
 * 手机软键盘弹出时，有的浏览器（iOS Safari）不缩布局视口，`fixed inset-0` 的界面下半截
 * 落在键盘后面。这里把可见区域（visualViewport）相对布局视口的上下缩进写进
 * `--vv-top` / `--vv-gap`，外壳与全屏面板据此贴着键盘上沿排版（同手机终端 App）。
 * 也有浏览器两者都缩，且先后不定：两边的 resize 都要重算，否则会留下过期的大缩进（黑屏）。
 * 两者都缩时 `--vv-gap` 为 0，所以软键盘是否弹出另按「可见高度比满高矮了一截」判断；
 * Android 返回键收起键盘不会让输入框失焦，也只能这样认。
 * 键盘收起后 resize 要等收起动画结束才来：焦点离开输入框就先按收起排版，之后的 resize 再校正。
 */
export function useVisualViewportInsets(enabled: boolean): void {
  useEffect(() => {
    const viewport = window.visualViewport
    if (!enabled || !viewport) return
    const root = document.documentElement
    const { setSoftKeyboardOpen } = useAppUiStore.getState()
    // 满高按宽度记：转屏后重新量。
    let fullHeight = 0
    let fullWidth = 0
    let lastTop = ""
    let lastGap = ""
    const applyInsets = (topPx: number, gapPx: number) => {
      const nextTop = `${Math.max(0, topPx)}px`
      const nextGap = `${Math.max(0, gapPx)}px`
      if (nextTop !== lastTop) {
        lastTop = nextTop
        root.style.setProperty("--vv-top", nextTop)
      }
      if (nextGap !== lastGap) {
        lastGap = nextGap
        root.style.setProperty("--vv-gap", nextGap)
      }
    }
    const sync = () => {
      if (viewport.width !== fullWidth) {
        fullWidth = viewport.width
        fullHeight = 0
      }
      fullHeight = Math.max(fullHeight, viewport.height)
      setSoftKeyboardOpen(fullHeight - viewport.height > KEYBOARD_MIN_HEIGHT)
      const gap = window.innerHeight - viewport.height - viewport.offsetTop
      applyInsets(viewport.offsetTop, gap)
    }
    const onFocusOut = (event: FocusEvent) => {
      if (!isTextInput(event.target) || isTextInput(event.relatedTarget)) return
      setSoftKeyboardOpen(false)
      applyInsets(0, 0)
    }
    sync()
    document.addEventListener("focusout", onFocusOut)
    viewport.addEventListener("resize", sync)
    viewport.addEventListener("scroll", sync)
    window.addEventListener("resize", sync)
    return () => {
      viewport.removeEventListener("resize", sync)
      viewport.removeEventListener("scroll", sync)
      window.removeEventListener("resize", sync)
      document.removeEventListener("focusout", onFocusOut)
      root.style.removeProperty("--vv-top")
      root.style.removeProperty("--vv-gap")
      setSoftKeyboardOpen(false)
    }
  }, [enabled])
}
