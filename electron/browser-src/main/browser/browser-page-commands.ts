import type { BrowserPageCommands } from "../../shared/browser/page/browser-page-commands"
import {
  isBrowserSitePermissionKey,
  isValidBrowserSitePermissionDecision,
} from "../../shared/browser/site-settings/browser-site-permission"
import type { BrowserGuestHost } from "./browser-guest-host"
import type { BrowserCertificateTrustController } from "./certificate-trust/browser-certificate-trust-controller"
import { respondToBrowserPagePrompt } from "./guest-lifecycle/prompts/browser-page-prompts"
import {
  listBrowserSitePermissions,
  setBrowserSitePermissionDecisions,
} from "./site-settings/permissions/browser-site-permission-store"

type Arg<K extends keyof BrowserPageCommands> = Partial<
  Parameters<BrowserPageCommands[K]>[0]
>

/** 执行主界面发来的一条命令；参数来自 IPC，逐项校验。 */
export async function runBrowserPageCommand(
  command: string,
  rawArgs: unknown,
  context: {
    host: BrowserGuestHost
    certificates: BrowserCertificateTrustController
    profileId: string
  }
): Promise<unknown> {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {}
  switch (command as keyof BrowserPageCommands) {
    case "respondPrompt": {
      const { requestId, answer = null } = args as Arg<"respondPrompt">
      const renderer = context.host.renderer()
      if (typeof requestId !== "string" || !renderer) return "rejected"
      return respondToBrowserPagePrompt(renderer, { requestId, answer })
    }
    case "sitePermissions":
      return listBrowserSitePermissions(context.profileId)
    case "setSitePermission": {
      const { origin, permission, decision } = args as Arg<"setSitePermission">
      if (
        typeof origin !== "string" ||
        !isBrowserSitePermissionKey(permission) ||
        (decision !== null &&
          !isValidBrowserSitePermissionDecision(permission, decision))
      ) {
        throw new Error("Invalid site permission")
      }
      setBrowserSitePermissionDecisions(
        context.profileId,
        origin,
        [permission],
        decision
      )
      return listBrowserSitePermissions(context.profileId)
    }
    case "proceedCertificate": {
      const { tabId, challengeId } = args as Arg<"proceedCertificate">
      return typeof tabId === "string" && typeof challengeId === "string"
        ? context.certificates.proceed(tabId, challengeId)
        : { ok: false, reason: "missing" }
    }
    default:
      throw new Error(`Unknown browser page command: ${command}`)
  }
}
