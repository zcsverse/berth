import { join } from "node:path"
import { app, webContents, type Session, type WebContents } from "electron"
import {
  setBrowserGuestHost,
  type BrowserGuestHost,
} from "./browser/browser-guest-host"
import { BrowserCertificateTrustController } from "./browser/certificate-trust/browser-certificate-trust-controller"
import { browserManager } from "./browser/guest-lifecycle/manager/browser-manager"
import { handleBrowserGuestLogin } from "./browser/guest-lifecycle/prompts/browser-http-auth-prompt"
import { installBrowserSessionPermissionHandlers } from "./browser/site-settings/permissions/browser-session-permission-handlers"
import { configureBrowserSitePermissionStore } from "./browser/site-settings/permissions/browser-site-permission-store"
import { attachBrowserLoadFailures } from "./browser/browser-load-failures"
import { runBrowserPageCommand } from "./browser/browser-page-commands"
import { runBrowserPasswordsCommand } from "./browser-passwords/browser-password-commands"
import {
  attachBrowserPasswordGuest,
  enableBrowserPasswordGuests,
} from "./browser-passwords/browser-password-guest-service"
import { openBrowserPasswordVault } from "./browser-passwords/browser-password-vault-access"
import {
  discardUnsealableBrowserSecretKey,
  prepareBrowserSecretStore,
} from "./host/browser-secret-store"

export { initializeBrowserProcessUserAgent } from "./browser/identity/browser-process-user-agent"

/** 只有一份登录身份；沿用 Orca 的键名，存储格式不分叉。 */
const PROFILE_ID = "default"

/** 内置浏览器里从 Orca 移植的功能（密码、网站权限、弹窗、证书），由 `electron/main.cjs` 装配。 */
export function createBrowserFeatures(options: {
  /** 与浏览器 Cookie 同在 Electron 的 userData 下。 */
  directory: string
  host: BrowserGuestHost
  /** 内置浏览器的分区。 */
  session: Session
}): {
  attachGuest: (guest: WebContents) => void
  passwords: (command: string, args: unknown) => Promise<unknown>
  page: (command: string, args: unknown) => Promise<unknown>
} {
  const keyFile = join(options.directory, "browser-passwords.key")
  setBrowserGuestHost(options.host)
  openBrowserPasswordVault(join(options.directory, "browser-passwords.json"))
  configureBrowserSitePermissionStore(options.directory)
  installBrowserSessionPermissionHandlers(options.session, PROFILE_ID)

  const certificates = new BrowserCertificateTrustController({
    resolveManagedGuestContext: (id) => {
      const tabId = options.host.tabIdOf(id)
      return tabId ? { browserPageId: tabId } : null
    },
    resolveWebContentsIdForPage: options.host.guestIdOf,
    resolveWebContents: (id) => webContents.fromId(id) ?? null,
    onFailureChanged: (id, failure) => {
      const tabId = options.host.tabIdOf(id)
      if (tabId) {
        options.host.send("browser://certificate-failure", { tabId, failure })
      }
    },
  })
  certificates.trustSession(options.session)
  app.on(
    "certificate-error",
    (event, guest, url, error, certificate, callback, isMainFrame) =>
      certificates.handleCertificateError({
        event,
        webContents: guest,
        url,
        error,
        certificate,
        callback,
        isMainFrame,
      })
  )
  app.on("login", (event, guest, details, authInfo, callback) =>
    handleBrowserGuestLogin(event, guest, details, authInfo, callback)
  )
  return {
    // 第一次打开网页才去取钥匙串，不用浏览器的人不会被系统弹窗打扰
    attachGuest(guest) {
      browserManager.attachGuest(guest)
      attachBrowserLoadFailures(guest, options.host, certificates)
      attachBrowserPasswordGuest(guest)
      void prepareBrowserSecretStore(keyFile).then(enableBrowserPasswordGuests)
    },
    async passwords(command, args) {
      await prepareBrowserSecretStore(keyFile)
      const result = await runBrowserPasswordsCommand(command, args)
      if (command === "deleteAll" && (result as { ok: boolean }).ok) {
        discardUnsealableBrowserSecretKey(keyFile)
      }
      return result
    },
    page: (command, args) =>
      runBrowserPageCommand(command, args, {
        host: options.host,
        certificates,
        profileId: PROFILE_ID,
      }),
  }
}
