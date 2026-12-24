import type { WebContents } from "electron"
import type { BrowserLoadError } from "../../shared/browser/workspaces/browser-workspace-types"
import type { BrowserGuestHost } from "./browser-guest-host"
import type { BrowserCertificateTrustController } from "./certificate-trust/browser-certificate-trust-controller"

const ERR_ABORTED = -3

/** 整页打不开时告诉主界面原因；重新加载时清掉。 */
export function attachBrowserLoadFailures(
  guest: WebContents,
  host: BrowserGuestHost,
  certificates: BrowserCertificateTrustController
): void {
  const guestId = guest.id
  const report = (error: BrowserLoadError | null) => {
    const tabId = host.tabIdOf(guestId)
    if (tabId) host.send("browser://load-error", { tabId, error })
  }
  guest.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return
    certificates.onMainFrameNavigationStarted(guestId)
    report(null)
  })
  guest.on(
    "did-fail-load",
    (_event, code, description, validatedUrl, isMainFrame) => {
      if (!isMainFrame || code === ERR_ABORTED) return
      report({ code, description, validatedUrl })
    }
  )
  guest.once("destroyed", () => certificates.onGuestRetired(guestId))
}
