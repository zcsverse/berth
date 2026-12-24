import { ipcRenderer } from "electron"
import { BROWSER_GUEST_LINK_CHORD_CLICK_CHANNEL } from "../shared/browser/guest-lifecycle/browser-guest-link-chord-click"
import { BROWSER_GUEST_NOOPENER_NAVIGATION_CHANNEL } from "../shared/browser/guest-lifecycle/browser-guest-noopener-navigation"
import { installBrowserGuestLinkChordClickReport } from "./browser/links/browser-guest-link-chord-click-report"
import { installBrowserGuestNoOpenerNavigationReport } from "./browser/links/browser-guest-noopener-navigation-report"
import { installBrowserPasswordDetector } from "./browser/passwords/browser-password-detector"

installBrowserGuestLinkChordClickReport((click) =>
  ipcRenderer.send(BROWSER_GUEST_LINK_CHORD_CLICK_CHANNEL, click)
)
installBrowserGuestNoOpenerNavigationReport((report) =>
  ipcRenderer.send(BROWSER_GUEST_NOOPENER_NAVIGATION_CHANNEL, report)
)

// Why no contextBridge exposure: page script must not be able to call into the detector.
installBrowserPasswordDetector({
  send: (channel, payload) => ipcRenderer.send(channel, payload),
  on: (channel, listener) => {
    ipcRenderer.on(channel, (_event, payload: unknown) => listener(payload))
  },
})
