import type {
  BrowserPagePromptResponse,
  BrowserPagePromptResult,
} from "../prompts/browser-page-prompt"
import type {
  BrowserSitePermissionDecision,
  BrowserSitePermissionEntry,
  BrowserSitePermissionKey,
} from "../site-settings/browser-site-permission"
import type { BrowserCertificateProceedResult } from "../workspaces/browser-workspace-types"

/** 主界面替用户回答网页的提问、管理网站权限；Agent / 远程碰不到。 */
export type BrowserPageCommands = {
  respondPrompt: (args: BrowserPagePromptResponse) => BrowserPagePromptResult
  sitePermissions: (args: object) => BrowserSitePermissionEntry[]
  /** `decision` 为 null 表示忘掉这个回答，下次再问。 */
  setSitePermission: (args: {
    origin: string
    permission: BrowserSitePermissionKey
    decision: BrowserSitePermissionDecision | null
  }) => BrowserSitePermissionEntry[]
  proceedCertificate: (args: {
    tabId: string
    challengeId: string
  }) => BrowserCertificateProceedResult
}
