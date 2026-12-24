import type { BrowserPageCommands } from "../../../electron/browser-src/shared/browser/page/browser-page-commands"
import { getElectronBridge } from "./platform"

export type { BrowserPagePromptRequest } from "../../../electron/browser-src/shared/browser/prompts/browser-page-prompt"
export {
  BROWSER_SITE_PERMISSIONS,
  browserExternalAppPermissionScheme,
  isBrowserExternalAppPermission,
  isBrowserSitePermissionDecision,
  type BrowserSitePermissionEntry,
  type BrowserSitePermissionKey,
} from "../../../electron/browser-src/shared/browser/site-settings/browser-site-permission"
export {
  browserCertificatePresentationLoadError,
  matchBrowserCertificateFailure,
} from "../../../electron/browser-src/shared/browser/certificate-trust/browser-certificate-failure-match"
export type {
  BrowserCertificateFailure,
  BrowserLoadError,
} from "../../../electron/browser-src/shared/browser/workspaces/browser-workspace-types"

/** 替用户回答网页的提问、管理网站权限（仅桌面端主界面）。 */
export async function browserPage<K extends keyof BrowserPageCommands>(
  command: K,
  args: Parameters<BrowserPageCommands[K]>[0]
): Promise<ReturnType<BrowserPageCommands[K]>> {
  const bridge = getElectronBridge()
  if (!bridge) throw new Error("Browser pages need the desktop app")
  return bridge.browser.page(command, args)
}

/** 网站显示名：https 只留域名，其余保留协议。 */
export function browserSiteName(origin: string): string {
  return origin.startsWith("https://") ? origin.slice(8) : origin
}
