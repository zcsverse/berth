import type { WebContents } from "electron"
import {
  BROWSER_PASSWORDS_RENDERER_EVENTS,
  type BrowserPasswordFieldFocusEvent,
} from "../../shared/browser/passwords/browser-passwords-types"
import { getBrowserGuestHost } from "../browser/browser-guest-host"
import { availableBrowserPasswordVault } from "./browser-password-vault-access"

export type BrowserPasswordPickerState = {
  focusedField: BrowserPasswordFieldFocusEvent | null
  pickerFocusTransfer: boolean
}

export function attachBrowserPasswordPickerKeyboard(
  guest: WebContents,
  state: BrowserPasswordPickerState,
  close: () => void
): void {
  guest.on("before-input-event", (event, input) => {
    if (
      input.type !== "keyDown" ||
      (input.key !== "ArrowDown" && input.key !== "Escape") ||
      input.control ||
      input.meta ||
      input.alt ||
      input.shift ||
      input.isAutoRepeat ||
      getBrowserGuestHost().isInjectingInput(guest) ||
      !state.focusedField ||
      !availableBrowserPasswordVault()
    ) {
      return
    }
    // 焦点在网页里，主界面收不到 Esc：由这里关掉列表，按键照常交给网页
    if (input.key === "Escape") {
      close()
      return
    }
    const host = getBrowserGuestHost()
    event.preventDefault()
    state.pickerFocusTransfer = true
    host.focusRenderer()
    host.send(BROWSER_PASSWORDS_RENDERER_EVENTS.fieldFocus, {
      ...state.focusedField,
      keyboardSelection: true,
    } satisfies BrowserPasswordFieldFocusEvent)
  })
}
