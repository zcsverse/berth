import type { WebContents } from "electron"
import { getBrowserGuestHost } from "../../browser-guest-host"
import {
  BROWSER_GUEST_LINK_CHORD_CLICK_CHANNEL,
  type BrowserGuestLinkChordClick,
} from "../../../../shared/browser/guest-lifecycle/browser-guest-link-chord-click"
import {
  BROWSER_GUEST_NOOPENER_NAVIGATION_CHANNEL,
  createNoOpenerNavigationTracker,
  type NoOpenerNavigationTracker,
} from "../../../../shared/browser/guest-lifecycle/browser-guest-noopener-navigation"

// Window-open details lack user activation; track browser-process input instead of page events.
const ACTIVATING_MOUSE_TYPES: ReadonlySet<string> = new Set([
  "mouseDown",
  "mouseUp",
])
const ACTIVATING_OTHER_INPUT_TYPES: ReadonlySet<string> = new Set([
  "keyDown",
  "rawKeyDown",
  "char",
  "touchStart",
  "touchEnd",
  "gestureTap",
  "pointerDown",
  "pointerUp",
])

export const BROWSER_GUEST_INPUT_GESTURE_WINDOW_MS = 1_000

/** Whether activation observed at `observedAt` still lets the page act on it. */
export function isRecentBrowserGuestInput(
  observedAt: number,
  now: number
): boolean {
  const elapsed = now - observedAt
  return elapsed >= 0 && elapsed <= BROWSER_GUEST_INPUT_GESTURE_WINDOW_MS
}

export type ActivatingBrowserGuestInputKind = "mouse" | "other"

const GESTURE_START_TYPES: ReadonlySet<Electron.InputEvent["type"]> = new Set([
  "mouseDown",
  "rawKeyDown",
  "keyDown",
  "touchStart",
  "pointerDown",
])

type BrowserInputListener = (
  ...event:
    | [kind: "mouse", input: Electron.MouseInputEvent]
    | [kind: "other", input: Electron.InputEvent]
) => void

function onBrowserInputOfTypes(
  contents: WebContents,
  mouseTypes: ReadonlySet<string>,
  otherTypes: ReadonlySet<string>,
  listener: BrowserInputListener
): () => void {
  // Why: input-event only sees the main frame's widget, so clicks in out-of-process (cross-site
  // or sandboxed) frames reach before-mouse-event alone.
  const onMouse = (
    _event: Electron.Event,
    mouse: Electron.MouseInputEvent
  ): void => {
    if (mouseTypes.has(mouse.type)) {
      listener("mouse", mouse)
    }
  }
  const onInput = (
    _event: Electron.Event,
    input: Electron.InputEvent
  ): void => {
    if (otherTypes.has(input.type)) {
      listener("other", input)
    }
  }
  contents.on("before-mouse-event", onMouse)
  contents.on("input-event", onInput)
  return () => {
    try {
      contents.off("before-mouse-event", onMouse)
      contents.off("input-event", onInput)
    } catch {
      // Contents may already be destroyed.
    }
  }
}

/** Calls `listener` for each click in any of the page's frames, and each key press or tap in its main frame. */
export function onActivatingBrowserGuestInput(
  contents: WebContents,
  listener: BrowserInputListener
): () => void {
  return onBrowserInputOfTypes(
    contents,
    ACTIVATING_MOUSE_TYPES,
    ACTIVATING_OTHER_INPUT_TYPES,
    listener
  )
}

function parseBrowserGuestLinkChordClick(
  payload: unknown
): BrowserGuestLinkChordClick | null {
  if (typeof payload !== "object" || payload === null) {
    return null
  }
  if (
    !Object.hasOwn(payload, "shiftKey") ||
    !Object.hasOwn(payload, "metaKey") ||
    !Object.hasOwn(payload, "ctrlKey") ||
    !Object.hasOwn(payload, "altKey")
  ) {
    return null
  }
  return {
    shiftKey: "shiftKey" in payload && payload.shiftKey === true,
    metaKey: "metaKey" in payload && payload.metaKey === true,
    ctrlKey: "ctrlKey" in payload && payload.ctrlKey === true,
    altKey: "altKey" in payload && payload.altKey === true,
  }
}

/** Shift+Cmd (Shift+Ctrl off macOS) on a click sends the link to the system browser, as elsewhere in Orca. */
export function isSystemBrowserLinkChord(
  payload: unknown,
  platform: NodeJS.Platform = process.platform
): boolean {
  const parsed = parseBrowserGuestLinkChordClick(payload)
  if (!parsed || !parsed.shiftKey || parsed.altKey) {
    return false
  }
  return platform === "darwin"
    ? parsed.metaKey && !parsed.ctrlKey
    : parsed.ctrlKey && !parsed.metaKey
}

export type LastBrowserGuestInput = {
  at: number
  startedAt: number
  byAgent: boolean
  guestWebContentsId: number
}

// Why per session: an extension reacts to its profile's pages without knowing which input set it off.
const lastInputBySession = new WeakMap<
  Electron.Session,
  LastBrowserGuestInput
>()

const lastDesktopUserInputStartedAtByGuest = new WeakMap<WebContents, number>()

function noteSessionInput(
  contents: WebContents,
  input: Electron.InputEvent,
  at: number,
  byAgent: boolean,
  startedAt = at
): void {
  let gestureStartedAt = startedAt
  if (!byAgent && GESTURE_START_TYPES.has(input.type)) {
    if (input.modifiers?.includes("isautorepeat")) {
      gestureStartedAt =
        lastDesktopUserInputStartedAtByGuest.get(contents) ?? startedAt
    } else {
      lastDesktopUserInputStartedAtByGuest.set(contents, startedAt)
    }
  }
  if (contents.session) {
    lastInputBySession.set(contents.session, {
      at,
      startedAt: gestureStartedAt,
      byAgent,
      guestWebContentsId: contents.id,
    })
  }
}

/** The latest activating input any guest in `session` received, and who sent it. */
export function getLastBrowserGuestInputInSession(
  session: Electron.Session
): LastBrowserGuestInput | null {
  return lastInputBySession.get(session) ?? null
}

/** A recent activating input; `byAgent` when an agent or remote viewer sent it, not this desktop's user. */
export type ObservedBrowserGuestGesture = {
  byAgent: boolean
  /** Its sender works with this desktop's windows: the user, or an agent's command on a page shown here, not a paired viewer. */
  fromThisDesktop: boolean
  /** The guest preload reported the system-browser chord for the desktop mouse click main observed. */
  systemBrowserChord: boolean
}

export type BrowserGuestInputGesture = {
  /** Single-use: one observed click cannot be replayed into a second window or tab. */
  consume: () => ObservedBrowserGuestGesture | null
  /** Single-use: matches a pending preload-reported noopener link or form navigation for this request. */
  consumeNoOpenerNavigation: NoOpenerNavigationTracker["consume"]
  hasRestrictedSandbox: NoOpenerNavigationTracker["hasRestrictedSandbox"]
  dispose: () => void
}

export function trackBrowserGuestInputGesture(
  guest: WebContents,
  {
    now = Date.now,
    onActivatingInput,
    isAgentCommandShownHere,
  }: {
    now?: () => number
    onActivatingInput?: (byAgent: boolean) => void
    /** An agent's command, not a paired viewer's relayed input, is driving this page, and this desktop shows it. */
    isAgentCommandShownHere?: (guestWebContentsId: number) => boolean
  } = {}
): BrowserGuestInputGesture {
  let lastGestureAt: number | null = null
  let lastGestureKind: ActivatingBrowserGuestInputKind | null = null
  let lastGestureByAgent = false
  let lastGestureFromThisDesktop = false
  let lastGestureSystemBrowserChord = false
  const noOpener = createNoOpenerNavigationTracker(
    now,
    isRecentBrowserGuestInput
  )
  let unsubscribe: (() => void) | null = null
  let stopInput: (() => void) | null = null
  const mousePresses = new Map<
    Electron.MouseInputEvent["button"],
    { at: number; byAgent: boolean }
  >()
  try {
    stopInput = onActivatingBrowserGuestInput(guest, (kind, input) => {
      lastGestureAt = now()
      lastGestureKind = kind
      lastGestureSystemBrowserChord = false
      noOpener.record(null)
      lastGestureByAgent = getBrowserGuestHost().isInjectingInput(guest)
      lastGestureFromThisDesktop =
        !lastGestureByAgent || isAgentCommandShownHere?.(guest.id) === true
      let startedAt = lastGestureAt
      if (kind === "mouse" && input.type === "mouseDown") {
        mousePresses.set(input.button, {
          at: startedAt,
          byAgent: lastGestureByAgent,
        })
      } else if (kind === "mouse" && input.type === "mouseUp") {
        const press = mousePresses.get(input.button)
        mousePresses.delete(input.button)
        if (press?.byAgent === lastGestureByAgent) {
          startedAt = press.at
        }
      }
      noteSessionInput(
        guest,
        input,
        lastGestureAt,
        lastGestureByAgent,
        startedAt
      )
      onActivatingInput?.(lastGestureByAgent)
    })
    // The preload click report follows main's mouseUp, so it can only qualify a recent desktop mouse click.
    const onGuestIpcMessage = (
      e: Electron.IpcMainEvent,
      ch: string,
      payload: unknown
    ): void => {
      if (ch === BROWSER_GUEST_NOOPENER_NAVIGATION_CHANNEL) {
        noOpener.record(payload, e)
        return
      }
      if (
        ch === BROWSER_GUEST_LINK_CHORD_CLICK_CHANNEL &&
        lastGestureAt !== null &&
        lastGestureKind === "mouse" &&
        !lastGestureByAgent &&
        isRecentBrowserGuestInput(lastGestureAt, now())
      ) {
        lastGestureSystemBrowserChord = isSystemBrowserLinkChord(payload)
      }
    }
    const onDidNavigate = (): void => noOpener.reset()
    guest.on("ipc-message", onGuestIpcMessage)
    guest.on("did-navigate", onDidNavigate)
    const releaseInput = stopInput
    unsubscribe = () => {
      releaseInput()
      try {
        guest.off("ipc-message", onGuestIpcMessage)
        guest.off("did-navigate", onDidNavigate)
      } catch {
        // Contents may already be destroyed.
      }
    }
  } catch {
    stopInput?.()
    // Fail closed: an unobservable input stream never counts as a gesture.
  }
  return {
    consume: () => {
      const observedAt = lastGestureAt
      const systemBrowserChord = lastGestureSystemBrowserChord
      lastGestureAt = null
      lastGestureKind = null
      lastGestureSystemBrowserChord = false
      return unsubscribe &&
        observedAt !== null &&
        isRecentBrowserGuestInput(observedAt, now())
        ? {
            byAgent: lastGestureByAgent,
            fromThisDesktop: lastGestureFromThisDesktop,
            systemBrowserChord,
          }
        : null
    },
    consumeNoOpenerNavigation: (request) =>
      unsubscribe ? noOpener.consume(request) : null,
    hasRestrictedSandbox: noOpener.hasRestrictedSandbox,
    dispose: () => {
      lastGestureAt = null
      lastGestureKind = null
      lastGestureSystemBrowserChord = false
      noOpener.reset()
      unsubscribe?.()
      unsubscribe = null
    },
  }
}
