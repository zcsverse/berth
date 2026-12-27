import type { WebContents } from "electron"

/** 内置浏览器（`electron/browser-manager.cjs`）给这里用的接口；网页一律用标签 id 指代。 */
export type BrowserGuestHost = {
  tabIdOf: (guestId: number) => string | null
  guestIdOf: (tabId: string) => number | null
  /** 发给主界面；事件名以 `browser://` 开头。 */
  send: (event: string, payload: unknown) => void
  focusRenderer: () => void
  /** 正在替远程或 Agent 向这个网页发按键。 */
  isInjectingInput: (guest: WebContents) => boolean
  /** 主界面；网页的提问在那里显示。 */
  renderer: () => WebContents | null
  /** 能否在内置浏览器里打开：只有 http(s)，且不是 Berth 自己的界面。 */
  isUrlAllowed: (url: string) => boolean
  /** 网页开出了一个独立小窗口（如第三方登录）。 */
  onPopup: (popup: WebContents) => void
  /** 网页拿到了摄像头或麦克风。 */
  onMediaGranted: (guest: WebContents) => void
  locale: () => string
}

let host: BrowserGuestHost | null = null

export function setBrowserGuestHost(next: BrowserGuestHost): void {
  host = next
}

export function getBrowserGuestHost(): BrowserGuestHost {
  if (!host) {
    throw new Error("browser guest host is not configured")
  }
  return host
}
