import { BrowserPasswordStore } from "./browser-password-store"

let vault: BrowserPasswordStore | null = null

export function openBrowserPasswordVault(filePath: string): void {
  vault = new BrowserPasswordStore(filePath)
}

export function browserPasswordVault(): BrowserPasswordStore {
  if (!vault) {
    throw new Error("browser password vault is not open")
  }
  return vault
}

/** 现在能用的保险库；没有系统加密保护或文件读不开时是 null。 */
export function availableBrowserPasswordVault(): BrowserPasswordStore | null {
  return vault?.availability().available ? vault : null
}
