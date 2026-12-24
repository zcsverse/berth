import type { Session } from "electron"
import type {
  BrowserSitePermissionDecision,
  BrowserSitePermissionKey,
} from "../../../../shared/browser/site-settings/browser-site-permission"
import {
  getBrowserSitePermissionDecision,
  setBrowserSitePermissionDecisions,
} from "./browser-site-permission-store"

export type BrowserSitePermissionMemory = {
  get(
    origin: string,
    permission: BrowserSitePermissionKey
  ): BrowserSitePermissionDecision | undefined
  set(
    origin: string,
    permissions: readonly BrowserSitePermissionKey[],
    decision: BrowserSitePermissionDecision
  ): void
}

export function savedBrowserSitePermissions(
  profileId: string
): BrowserSitePermissionMemory {
  return {
    get: (origin, permission) =>
      getBrowserSitePermissionDecision(profileId, origin, permission),
    set: (origin, permissions, decision) =>
      setBrowserSitePermissionDecisions(
        profileId,
        origin,
        permissions,
        decision
      ),
  }
}

const memoryBySession = new WeakMap<Session, BrowserSitePermissionMemory>()

/** Lets prompts outside the permission handler, like opening apps, use the session's answers. */
export function registerBrowserSessionSitePermissions(
  sess: Session,
  memory: BrowserSitePermissionMemory
): void {
  memoryBySession.set(sess, memory)
}

/** Null for sessions that never ask sites. */
export function browserSessionSitePermissions(
  sess: Session
): BrowserSitePermissionMemory | null {
  return memoryBySession.get(sess) ?? null
}
