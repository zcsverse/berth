import { ipcMain, type IpcMainEvent, type WebContents } from "electron"
import {
  attachBrowserPasswordPickerKeyboard,
  type BrowserPasswordPickerState,
} from "./browser-password-picker-keyboard"
import { randomUUID } from "node:crypto"
import {
  BROWSER_PASSWORDS_GUEST_CHANNELS,
  BROWSER_PASSWORDS_RENDERER_EVENTS,
  BROWSER_PASSWORDS_TO_GUEST_CHANNELS,
  type BrowserPasswordFieldBlurEvent,
  type BrowserPasswordFieldFocusEvent,
  type BrowserPasswordFillOutcome,
  type BrowserPasswordFillRequest,
  type BrowserPasswordFillResult,
  type BrowserPasswordGuestEnable,
  type BrowserPasswordGuestFieldFocused,
  type BrowserPasswordSuggestion,
} from "../../shared/browser/passwords/browser-passwords-types"
import { getBrowserGuestHost } from "../browser/browser-guest-host"
import { BrowserPasswordLoginTracker } from "./browser-password-login-tracker"
import { toBrowserPasswordOrigin } from "./browser-password-origin"
import {
  closeBrowserPasswordSavePrompt,
  closeBrowserPasswordSavePromptsForGuest,
  offerBrowserPasswordSave,
} from "./browser-password-save-prompts"
import { confirmBrowserPasswordFill } from "./browser-password-reauth"
import { availableBrowserPasswordVault } from "./browser-password-vault-access"
import {
  readBrowserPasswordCapture,
  readBrowserPasswordFieldFocused,
  readBrowserPasswordFillResult,
  readBrowserPasswordFormSummaries,
  readBrowserPasswordSubmitted,
  readBrowserPasswordToken,
} from "./browser-password-guest-payloads"

type GuestState = BrowserPasswordPickerState & {
  guest: WebContents
  tracker: BrowserPasswordLoginTracker
}

type PendingFill = {
  resolve: (result: BrowserPasswordFillResult) => void
  timer: NodeJS.Timeout
}

const FILL_REPLY_TIMEOUT_MS = 3000

const guests = new Map<number, GuestState>()
const pendingFills = new Map<string, PendingFill>()
let guestHandlersInstalled = false

/** Starts password detection for a browsing guest; documents opt in on every dom-ready. */
export function attachBrowserPasswordGuest(guest: WebContents): void {
  installGuestHandlers()
  if (guests.has(guest.id)) {
    return
  }
  let lastOfferedPromptId: string | null = null
  const state: GuestState = {
    guest,
    tracker: new BrowserPasswordLoginTracker({
      onLoginSucceeded: (login) => {
        const vault = availableBrowserPasswordVault()
        lastOfferedPromptId = vault?.settings().offerToSave
          ? offerBrowserPasswordSave({ guestId: guest.id, vault, login })
          : null
      },
      onLoginRetracted: () => {
        if (lastOfferedPromptId) {
          closeBrowserPasswordSavePrompt(lastOfferedPromptId)
          lastOfferedPromptId = null
        }
      },
      schedule: (delayMs, run) => {
        const timer = setTimeout(run, delayMs)
        return () => clearTimeout(timer)
      },
      now: Date.now,
    }),
    focusedField: null,
    pickerFocusTransfer: false,
  }
  guests.set(guest.id, state)

  attachBrowserPasswordPickerKeyboard(guest, state, () => clearFocus(state))
  guest.on("dom-ready", () => {
    state.tracker.documentReady()
    enableDetection(state)
  })
  guest.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) {
      return
    }
    clearFocus(state)
    // Address-bar, back/forward and Berth reloads carry no initiating frame; page navigations do.
    state.tracker.navigationStarted(details.initiator != null)
  })
  guest.on("did-fail-load", (_e, _c, _d, _u, isMain) => {
    if (isMain) {
      state.tracker.navigationFailed()
    }
  })
  guest.on("did-navigate", (_e, _u, code) => state.tracker.navigated(code))
  guest.once("destroyed", () => {
    state.tracker.dispose()
    guests.delete(guest.id)
    closeBrowserPasswordSavePromptsForGuest(guest.id)
  })
}

function enableDetection(state: GuestState): void {
  if (availableBrowserPasswordVault()) {
    const enable: BrowserPasswordGuestEnable = {
      reportPageForms: state.tracker.wantsPageForms(),
    }
    state.guest.send(BROWSER_PASSWORDS_TO_GUEST_CHANNELS.enable, enable)
  }
}

/** 保险库刚可用（钥匙串取到密钥）时，让已经打开的网页开始识别。 */
export function enableBrowserPasswordGuests(): void {
  for (const state of guests.values()) {
    enableDetection(state)
  }
}

/** The guest state for a message only if it came from that guest's top frame, with its origin. */
function guestMessageContext(
  event: IpcMainEvent
): { state: GuestState; origin: string } | null {
  const state = guests.get(event.sender.id)
  const frame = event.senderFrame
  if (
    !state ||
    !frame ||
    frame !== state.guest.mainFrame ||
    !availableBrowserPasswordVault()
  ) {
    return null
  }
  // Why the frame's committed origin and never the payload: a page can claim any site it likes.
  const origin = toBrowserPasswordOrigin(frame.origin)
  return origin ? { state, origin } : null
}

function installGuestHandlers(): void {
  if (guestHandlersInstalled) {
    return
  }
  guestHandlersInstalled = true
  const channels = BROWSER_PASSWORDS_GUEST_CHANNELS
  const onGuest = <T>(
    channel: string,
    read: (payload: unknown) => T | null,
    handle: (context: { state: GuestState; origin: string }, value: T) => void
  ): void => {
    ipcMain.on(channel, (event, payload: unknown) => {
      const context = guestMessageContext(event)
      const value = read(payload)
      if (context && value) {
        handle(context, value)
      }
    })
  }
  onGuest(channels.typed, readBrowserPasswordCapture, (ctx, capture) =>
    ctx.state.tracker.typed(ctx.origin, capture)
  )
  onGuest(channels.submitted, readBrowserPasswordSubmitted, (ctx, submitted) =>
    ctx.state.tracker.submitted(ctx.origin, submitted)
  )
  const readSig = (payload: unknown): string | null =>
    readBrowserPasswordToken(payload, "formSignature")
  onGuest(channels.formGone, readSig, (ctx, sig) =>
    ctx.state.tracker.formGone(sig)
  )
  onGuest(channels.formReturned, readSig, (ctx, sig) =>
    ctx.state.tracker.formReturned(sig)
  )
  onGuest(channels.pageForms, readBrowserPasswordFormSummaries, (ctx, forms) =>
    ctx.state.tracker.pageForms(forms)
  )
  onGuest(
    channels.fieldFocused,
    readBrowserPasswordFieldFocused,
    (ctx, focused) => showSuggestions(ctx.state, ctx.origin, focused)
  )
  ipcMain.on(channels.fieldBlurred, (event, payload: unknown) => {
    const context = guestMessageContext(event)
    const fieldToken = readBrowserPasswordToken(payload, "fieldToken")
    if (
      context &&
      fieldToken &&
      context.state.focusedField?.fieldToken === fieldToken
    ) {
      if (
        context.state.pickerFocusTransfer &&
        readBrowserPasswordToken(payload, "reason") === "focusout"
      ) {
        context.state.pickerFocusTransfer = false
        return
      }
      clearFocus(context.state)
    }
  })
  onGuest(
    channels.fillResult,
    readBrowserPasswordFillResult,
    (_ctx, result) => {
      const pending = pendingFills.get(result.requestId)
      if (pending) {
        pendingFills.delete(result.requestId)
        clearTimeout(pending.timer)
        pending.resolve(result)
      }
    }
  )
}

function showSuggestions(
  state: GuestState,
  origin: string,
  focused: BrowserPasswordGuestFieldFocused
): void {
  // No password generation in v1, so a new-password field has nothing to offer.
  if (focused.role === "new-password") {
    return
  }
  const matches = availableBrowserPasswordVault()?.findForOrigin(origin)
  if (!matches?.ok) {
    return
  }
  const suggestions: BrowserPasswordSuggestion[] = [
    ...matches.value.exact.map((entry) => ({ entry, exactOrigin: true })),
    ...matches.value.sameSite.map((entry) => ({ entry, exactOrigin: false })),
  ].map(({ entry, exactOrigin }) => ({
    entryId: entry.id,
    username: entry.username,
    origin: entry.origin,
    exactOrigin,
  }))
  if (suggestions.length === 0) {
    return
  }
  const host = getBrowserGuestHost()
  const tabId = host.tabIdOf(state.guest.id)
  if (!tabId) {
    return
  }
  const payload: BrowserPasswordFieldFocusEvent = {
    tabId,
    fieldToken: focused.fieldToken,
    role: focused.role,
    rect: focused.rect,
    viewportWidth: focused.viewportWidth,
    suggestions,
  }
  state.focusedField = payload
  state.pickerFocusTransfer = false
  host.send(BROWSER_PASSWORDS_RENDERER_EVENTS.fieldFocus, payload)
}

function clearFocus(state: GuestState): void {
  const fieldToken = state.focusedField?.fieldToken
  if (!fieldToken) {
    return
  }
  state.focusedField = null
  state.pickerFocusTransfer = false
  const host = getBrowserGuestHost()
  const tabId = host.tabIdOf(state.guest.id)
  if (tabId) {
    const payload: BrowserPasswordFieldBlurEvent = {
      tabId,
      fieldToken,
    }
    host.send(BROWSER_PASSWORDS_RENDERER_EVENTS.fieldBlur, payload)
  }
}

/** Fills one saved login into the field the user picked it for, after Berth's own UI was clicked. */
export async function fillBrowserPassword(input: {
  tabId: string
  fieldToken: string
  entryId: string
}): Promise<BrowserPasswordFillOutcome> {
  const guestId = getBrowserGuestHost().guestIdOf(input.tabId)
  const state = guestId === null ? undefined : guests.get(guestId)
  const vault = availableBrowserPasswordVault()
  if (!state || !vault || state.guest.isDestroyed()) {
    return { ok: false, reason: "unavailable" }
  }
  // Why recheck now: the page may have navigated between showing the list and the click.
  const frame = state.guest.mainFrame
  const origin = toBrowserPasswordOrigin(frame.origin)
  const matches = origin ? vault.findForOrigin(origin) : null
  const entry = matches?.ok
    ? [...matches.value.exact, ...matches.value.sameSite].find(
        (item) => item.id === input.entryId
      )
    : undefined
  if (entry) {
    if (!(await confirmBrowserPasswordFill())) {
      return { ok: false, reason: "unavailable" }
    }
  }
  // Why again after Touch ID: the page can navigate while the prompt is up, and the password must
  // reach only the frame and origin it was matched for, never whatever document replaced it.
  if (
    state.guest.isDestroyed() ||
    frame.isDestroyed() ||
    frame.detached ||
    frame !== state.guest.mainFrame ||
    toBrowserPasswordOrigin(frame.origin) !== origin
  ) {
    return { ok: false, reason: "unavailable" }
  }
  const password = entry ? vault.getPassword(entry.id) : null
  if (!entry || !password?.ok) {
    return { ok: false, reason: "unavailable" }
  }
  const request: BrowserPasswordFillRequest = {
    requestId: randomUUID(),
    fieldToken: input.fieldToken,
    username: entry.username || null,
    password: password.value,
  }
  const result = await new Promise<BrowserPasswordFillResult>((resolve) => {
    pendingFills.set(request.requestId, {
      resolve,
      timer: setTimeout(() => {
        pendingFills.delete(request.requestId)
        resolve({
          requestId: request.requestId,
          ok: false,
          reason: "field-gone",
        })
      }, FILL_REPLY_TIMEOUT_MS),
    })
    frame.send(BROWSER_PASSWORDS_TO_GUEST_CHANNELS.fill, request)
  })
  if (result.ok) {
    vault.markUsed(entry.id)
  }
  return result
}
