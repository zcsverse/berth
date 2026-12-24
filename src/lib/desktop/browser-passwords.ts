import type { BrowserPasswordsCommands } from "../../../electron/browser-src/shared/browser/passwords/browser-passwords-types"
import { getElectronBridge } from "./platform"

export type {
  BrowserPasswordEntryEditResult,
  BrowserPasswordEntryInput,
  BrowserPasswordEntrySummary,
  BrowserPasswordFieldBlurEvent,
  BrowserPasswordFieldFocusEvent,
  BrowserPasswordImportResult,
  BrowserPasswordImportSource,
  BrowserPasswordSavePrompt,
  BrowserPasswordSavePromptAction,
  BrowserPasswordSuggestion,
  BrowserPasswordsStatus,
} from "../../../electron/browser-src/shared/browser/passwords/browser-passwords-types"

/** 内置浏览器的密码管理（仅桌面端主界面）。 */
export async function browserPasswords<
  K extends keyof BrowserPasswordsCommands,
>(
  command: K,
  args: Parameters<BrowserPasswordsCommands[K]>[0]
): Promise<ReturnType<BrowserPasswordsCommands[K]>> {
  const bridge = getElectronBridge()
  if (!bridge) throw new Error("Browser passwords need the desktop app")
  return bridge.browser.passwords(command, args)
}

/** 列表里显示的网站名：去掉 `https://`。 */
export function browserPasswordHost(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}
