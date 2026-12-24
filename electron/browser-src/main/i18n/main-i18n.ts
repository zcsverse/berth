import { getBrowserGuestHost } from "../browser/browser-guest-host"

const ZH_CN: Record<string, string> = {
  "browser.popup.notSecure": "不安全",
  "browser.popup.unknownOrigin": "未知来源",
}

/** 弹窗标题栏里仅有的几个词，跟随界面语言。 */
export function translateMain(key: string, english: string): string {
  return getBrowserGuestHost().locale().startsWith("zh")
    ? (ZH_CN[key] ?? english)
    : english
}
