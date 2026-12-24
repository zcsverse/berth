import type {
  BrowserExternalAppAnswer,
  BrowserExternalAppPrompt,
} from "./browser-external-app"
import type {
  BrowserHttpAuthCredentials,
  BrowserHttpAuthPrompt,
} from "./browser-http-auth"
import type {
  BrowserSitePermissionDecision,
  BrowserSitePermissionPrompt,
} from "../site-settings/browser-site-permission"

/** Every prompt a page in the built-in browser can raise: what it shows, and an answer. */
export type BrowserPagePromptKinds = {
  "external-app": {
    details: BrowserExternalAppPrompt
    answer: BrowserExternalAppAnswer
  }
  "http-auth": {
    details: BrowserHttpAuthPrompt
    answer: BrowserHttpAuthCredentials
  }
  "site-permission": {
    details: BrowserSitePermissionPrompt
    answer: BrowserSitePermissionDecision
  }
}

export type BrowserPagePromptKind = keyof BrowserPagePromptKinds

export type BrowserPagePromptDetails<K extends BrowserPagePromptKind> =
  BrowserPagePromptKinds[K]["details"]

export type BrowserPagePromptAnswer<K extends BrowserPagePromptKind> =
  BrowserPagePromptKinds[K]["answer"]

/** `tabId` is null for popup windows, which ask whatever tab is showing. */
export type BrowserPagePromptRequest = {
  [K in BrowserPagePromptKind]: {
    requestId: string
    tabId: string | null
    kind: K
    details: BrowserPagePromptDetails<K>
  }
}[BrowserPagePromptKind]

export type BrowserPagePromptResponse = {
  requestId: string
  /** Null: the user declined or dismissed it. */
  answer: unknown
}

/** `failed`: the user said yes but Berth could not carry it out, e.g. no app opens the link. */
export type BrowserPagePromptResult = "rejected" | "answered" | "failed"
