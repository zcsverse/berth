import { app, systemPreferences } from "electron"
import { runProcess } from "../process/run-process"
import { browserPasswordVault } from "./browser-password-vault-access"
import type { BrowserPasswordReauthMethod } from "../../shared/browser/passwords/browser-passwords-types"

// Chrome and Firefox both keep a successful check for five minutes.
const REAUTH_VALIDITY_MS = 5 * 60 * 1000

/** 触控 ID 弹窗里「Berth 想要…」后面的话，跟随系统语言。 */
const REASONS = {
  show: ["show a saved password", "显示已保存的密码"],
  copy: ["copy a saved password", "拷贝已保存的密码"],
  fill: ["fill a saved password", "填充已保存的密码"],
  settings: ["change password settings", "更改密码设置"],
  "delete-all": ["delete all saved passwords", "删除全部已保存的密码"],
} as const

let lastReauthAt: number | null = null
let touchIdEnrolled: Promise<boolean> | null = null

// Why enrollment, not canPromptTouchID: lockout or a closed lid also make that false, and those must
// not count as a Mac without Touch ID.
function isTouchIdEnrolled(): Promise<boolean> {
  touchIdEnrolled ??= runProcess({
    program: "/usr/bin/bioutil",
    args: ["-c"],
    timeoutMs: 5_000,
  })
    .then(
      (result) =>
        result.code === 0 &&
        Number(/(\d+) biometric template/.exec(result.stdout)?.[1]) > 0
    )
    .catch(() => false)
  return touchIdEnrolled
}

export async function browserPasswordReauthMethod(): Promise<BrowserPasswordReauthMethod> {
  if (process.platform !== "darwin") {
    return "none"
  }
  if (systemPreferences.canPromptTouchID()) {
    return "touch-id"
  }
  return (await isTouchIdEnrolled()) ? "touch-id-unavailable" : "none"
}

/**
 * Asks the OS to confirm the user before a password leaves the vault for display or the clipboard.
 * Why this is a confirmation step, not encryption: Touch ID here only gates Berth's own UI (Electron's
 * promptTouchID releases no key). Windows Hello and Linux have no Electron API, so they pass; the
 * Settings page says so.
 */
export async function confirmBrowserPasswordOwner(
  reason: keyof typeof REASONS,
  options: { always?: boolean } = {}
): Promise<boolean> {
  const now = Date.now()
  if (
    !options.always &&
    lastReauthAt !== null &&
    now - lastReauthAt < REAUTH_VALIDITY_MS
  ) {
    return true
  }
  const method = await browserPasswordReauthMethod()
  if (method !== "touch-id") {
    return method === "none"
  }
  try {
    await systemPreferences.promptTouchID(
      REASONS[reason][app.getLocale().startsWith("zh") ? 1 : 0]
    )
  } catch {
    return false
  }
  lastReauthAt = Date.now()
  return true
}

export async function confirmBrowserPasswordFill(): Promise<boolean> {
  return (
    !browserPasswordVault().settings().fillRequiresReauth ||
    confirmBrowserPasswordOwner("fill", { always: true })
  )
}
