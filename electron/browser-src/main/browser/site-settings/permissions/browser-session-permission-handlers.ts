import type { Session } from "electron"
import { getBrowserGuestHost } from "../../browser-guest-host"
import { browserManager } from "../../guest-lifecycle/manager/browser-manager"
import { allowsBrowserWebAuthnPermission } from "../../webauthn/browser-webauthn-access"
import {
  hasSystemMediaAccess,
  requestSystemMediaAccess,
} from "./browser-media-access"
import {
  isAutoGrantedBrowserSessionPermission,
  browserSitePermissionsFor,
} from "./browser-session-permission-policy"
import {
  answerBrowserLocalNetworkCheck,
  browserSitePermissionRequestingOrigin,
  decideBrowserSitePermissions,
  isBrowserSitePermissionAllowed,
} from "./browser-site-permission-prompt"
import {
  registerBrowserSessionSitePermissions,
  savedBrowserSitePermissions,
} from "./browser-site-permission-memory"

type RestrictedFileSystemAccessListener = (
  event: Electron.Event,
  details: Electron.FileSystemAccessRestrictedDetails,
  callback: (action: "allow" | "deny" | "tryAgain") => void
) => void

// Chromium waits for an answer on blocklisted system folders; without one the page hangs.
const denyRestrictedFileSystemAccess: RestrictedFileSystemAccessListener = (
  _event,
  _details,
  callback
) => callback("deny")

function resolvePermissionNoticeUrl(
  webContents: Electron.WebContents,
  details: Electron.PermissionRequest | undefined
): string {
  const requestingUrl = details?.requestingUrl
  if (!requestingUrl) {
    return webContents.getURL()
  }
  try {
    return new URL(requestingUrl).origin === "null" ? "" : requestingUrl
  } catch {
    return ""
  }
}

export function installBrowserSessionPermissionHandlers(
  sess: Session,
  profileId: string
): void {
  // Electron answers every File System Access grant here, overriding Chromium's own;
  // the user's pick or drop is the consent, and handles a site stores keep their access.
  const isAutoGranted = (permission: string): boolean =>
    isAutoGrantedBrowserSessionPermission(permission) ||
    permission === "fileSystem"
  const siteMemory = savedBrowserSitePermissions(profileId)
  registerBrowserSessionSitePermissions(sess, siteMemory)
  sess.on("file-system-access-restricted", denyRestrictedFileSystemAccess)
  sess.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      if (
        permission === "openExternal" &&
        browserManager.requestExternalAppLaunch(
          webContents,
          "externalURL" in details ? details.externalURL : undefined,
          () => resolvePermissionNoticeUrl(webContents, details) || null
        )
      ) {
        // Berth launches approved apps itself; deny Chromium's duplicate launch.
        callback(false)
        return
      }
      const mediaRequest = "mediaTypes" in details ? details : undefined
      const sitePermissions = browserSitePermissionsFor(
        permission,
        mediaRequest?.mediaTypes
      )
      if (!sitePermissions) {
        callback(isAutoGranted(permission))
        return
      }
      const decide = async (): Promise<boolean> => {
        const allowed = await decideBrowserSitePermissions({
          requester: webContents,
          frameOrigin: sitePermissions.includes("notifications")
            ? browserSitePermissionRequestingOrigin(webContents, details)
            : null,
          memory: siteMemory,
          permissions: sitePermissions,
        })
        if (!allowed || permission !== "media") {
          return allowed
        }
        // macOS also gates camera and mic per app.
        const granted = await requestSystemMediaAccess(mediaRequest)
        if (granted) getBrowserGuestHost().onMediaGranted(webContents)
        return granted
      }
      void decide().then(callback, (error: unknown) => {
        console.error("[permissions] Browser site permission failed:", error)
        callback(false)
      })
    }
  )
  sess.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      if (allowsBrowserWebAuthnPermission(permission, details)) {
        return true
      }
      const sitePermissions = browserSitePermissionsFor(
        permission,
        details?.mediaType ? [details.mediaType] : undefined
      )
      if (sitePermissions) {
        const source = {
          // Service-worker checks have no WebContents; use their requesting origin.
          pageUrl: webContents?.getURL() ?? requestingOrigin,
          // Checks supply the frame's inherited origin.
          frameOrigin: requestingOrigin,
        }
        if (sitePermissions.includes("local-network")) {
          return answerBrowserLocalNetworkCheck({
            requester: webContents,
            source,
            memory: siteMemory,
          })
        }
        return (
          isBrowserSitePermissionAllowed({
            source,
            memory: siteMemory,
            permissions: sitePermissions,
          }) &&
          (permission !== "media" || hasSystemMediaAccess(details?.mediaType))
        )
      }
      return isAutoGranted(permission)
    }
  )
}
