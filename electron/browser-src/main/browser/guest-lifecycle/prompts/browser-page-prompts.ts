import { randomUUID } from "node:crypto"
import type {
  BrowserPagePromptAnswer,
  BrowserPagePromptDetails,
  BrowserPagePromptKind,
  BrowserPagePromptResponse,
  BrowserPagePromptResult,
} from "../../../../shared/browser/prompts/browser-page-prompt"
import { BROWSER_SITE_PERMISSION_LOCAL_FILES_ORIGIN } from "../../../../shared/browser/site-settings/browser-site-permission"
import {
  isBrowserPagePromptQuiet,
  quietBrowserPagePrompts,
} from "./browser-page-prompt-quiet"
import { getBrowserGuestHost } from "../../browser-guest-host"

export const BROWSER_PAGE_PROMPT_TIMEOUT_MS = 120_000

export type BrowserPagePromptTarget = {
  browserPageId: string
  renderer: Electron.WebContents
  /** Popup windows ask regardless of whether their opener's tab is visible. */
  standaloneWindow: boolean
}

type SettlePrompt<A> = (
  answer: A | null
) => void | "failed" | Promise<void | "failed">

type PendingPrompt = {
  kind: BrowserPagePromptKind
  coalesceKey: string | undefined
  requester: Electron.WebContents
  browserPageId: string
  /** True for standalone popup windows whose visibility is independent of the opener tab. */
  standaloneWindow: boolean
  renderer: Electron.WebContents
  parseAnswer: (value: unknown) => unknown
  settles: ((value: unknown) => ReturnType<SettlePrompt<unknown>>)[]
  timer: ReturnType<typeof setTimeout>
  unwatch: (() => void)[]
}

/** Only prompting schedules settle; refused and no-window leave settlement to the caller. */
export type BrowserPagePromptOpening = "prompting" | "refused" | "no-window"

const pendingPrompts = new Map<string, PendingPrompt>()

export function browserPagePromptOrigin(rawUrl: string | null): string | null {
  if (!rawUrl) {
    return null
  }
  try {
    const { origin } = new URL(rawUrl)
    return origin === "null" ? null : origin
  } catch {
    return null
  }
}

/** Returns null for opaque sites; local files share one permission origin. */
export function browserSitePermissionOrigin(
  rawUrl: string | null
): string | null {
  return rawUrl?.startsWith("file:")
    ? BROWSER_SITE_PERMISSION_LOCAL_FILES_ORIGIN
    : browserPagePromptOrigin(rawUrl)
}

function takePending(requestId: string): PendingPrompt | null {
  const pending = pendingPrompts.get(requestId)
  if (!pending) {
    return null
  }
  clearTimeout(pending.timer)
  for (const unwatch of pending.unwatch) {
    unwatch()
  }
  pendingPrompts.delete(requestId)
  return pending
}

function bindSettle<A>(
  parseAnswer: (value: unknown) => A | undefined,
  settle: SettlePrompt<A>
): PendingPrompt["settles"][number] {
  return (value) => settle(value === null ? null : (parseAnswer(value) ?? null))
}

async function runSettles(
  pending: PendingPrompt,
  answer: unknown
): Promise<"answered" | "failed"> {
  const results = await Promise.all(
    pending.settles.map(async (settle) => {
      try {
        return await settle(answer)
      } catch (error) {
        console.warn(`[browser] ${pending.kind} prompt answer failed:`, error)
        return "failed"
      }
    })
  )
  return results.includes("failed") ? "failed" : "answered"
}

function closePrompt(requestId: string, quiet: boolean): void {
  const pending = takePending(requestId)
  if (!pending) {
    return
  }
  try {
    getBrowserGuestHost().send("browser://page-prompt-closed", { requestId })
  } catch {
    // Renderer may be destroyed between the check and send.
  }
  if (quiet) {
    quietBrowserPagePrompts(pending.requester)
  }
  void runSettles(pending, null)
}

function closeWhenGone(
  requestId: string,
  contents: Electron.WebContents,
  { orNavigates }: { orNavigates: boolean }
): () => void {
  const close = (): void => closePrompt(requestId, false)
  contents.on("destroyed", close)
  contents.on("render-process-gone", close)
  if (orNavigates) {
    contents.on("did-navigate", close)
  }
  return () => {
    try {
      contents.off("destroyed", close)
      contents.off("render-process-gone", close)
      contents.off("did-navigate", close)
    } catch {
      // Contents may already be destroyed.
    }
  }
}

// Requests share a prompt only when requester, kind and an explicit coalescing key match.
export function openBrowserPagePrompt<K extends BrowserPagePromptKind>(args: {
  kind: K
  requester: Electron.WebContents
  target: BrowserPagePromptTarget | null
  details: () => BrowserPagePromptDetails<K>
  coalesceKey?: string
  parseAnswer: (value: unknown) => BrowserPagePromptAnswer<K> | undefined
  settle: SettlePrompt<BrowserPagePromptAnswer<K>>
}): BrowserPagePromptOpening {
  const { requester, target } = args
  if (!target || requester.isDestroyed() || target.renderer.isDestroyed()) {
    return "no-window"
  }
  if (isBrowserPagePromptQuiet(requester)) {
    return "refused"
  }
  for (const pending of pendingPrompts.values()) {
    const samePage =
      pending.requester.id === requester.id ||
      (!pending.standaloneWindow &&
        !target.standaloneWindow &&
        pending.browserPageId === target.browserPageId)
    if (!samePage) {
      continue
    }
    if (
      args.coalesceKey !== undefined &&
      pending.requester.id === requester.id &&
      pending.kind === args.kind &&
      pending.coalesceKey === args.coalesceKey
    ) {
      pending.settles.push(bindSettle(args.parseAnswer, args.settle))
      return "prompting"
    }
    return "refused"
  }
  const requestId = randomUUID()
  pendingPrompts.set(requestId, {
    kind: args.kind,
    coalesceKey: args.coalesceKey,
    requester,
    ...target,
    parseAnswer: args.parseAnswer,
    settles: [bindSettle(args.parseAnswer, args.settle)],
    timer: setTimeout(
      () => closePrompt(requestId, true),
      BROWSER_PAGE_PROMPT_TIMEOUT_MS
    ),
    unwatch: [
      closeWhenGone(requestId, requester, { orNavigates: true }),
      closeWhenGone(requestId, target.renderer, { orNavigates: false }),
    ],
  })
  getBrowserGuestHost().send("browser://page-prompt", {
    requestId,
    tabId: target.standaloneWindow ? null : target.browserPageId,
    kind: args.kind,
    details: args.details(),
  })
  return "prompting"
}

export async function respondToBrowserPagePrompt(
  sender: Electron.WebContents,
  response: BrowserPagePromptResponse
): Promise<BrowserPagePromptResult> {
  if (!response || typeof response.requestId !== "string") {
    return "rejected"
  }
  const pending = pendingPrompts.get(response.requestId)
  if (!pending || pending.renderer.id !== sender.id) {
    return "rejected"
  }
  return answerPending(response, pending)
}

async function answerPending(
  response: BrowserPagePromptResponse,
  pending: PendingPrompt
): Promise<BrowserPagePromptResult> {
  const answer =
    response.answer === null ? null : pending.parseAnswer(response.answer)
  if (answer === undefined) {
    return "rejected"
  }
  takePending(response.requestId)
  if (answer === null) {
    quietBrowserPagePrompts(pending.requester)
  }
  return runSettles(pending, response.answer)
}
