import { shell } from "electron"
import { normalizeExternalBrowserUrl } from "../../../../shared/browser/navigation/browser-url"
import { getBrowserGuestHost } from "../../browser-guest-host"
import {
  trackBrowserGuestInputGesture,
  type ObservedBrowserGuestGesture,
} from "../input/browser-guest-input-gesture"
import {
  buildManagedGuestChildPopupResponse,
  resolveGuestNoOpenerPopup,
} from "../popups/browser-guest-noopener-popup"
import {
  createPageInitiatedTabBudget,
  type PageInitiatedTabBudget,
} from "../popups/browser-page-initiated-tab-budget"
import {
  isSystemBrowserChordPopupRequest,
  normalizeBrowserPopupUrl,
  shouldAnswerPopupAsBrowserTab,
  type NewBrowserTabPopupRequest,
} from "../popups/browser-popup-new-tab-intent"
import { isRejectedNativeBrowserPopup } from "../popups/presentation/browser-popup-native-window"
import type { PopupChildWindowOptions } from "../popups/presentation/browser-popup-window-contract"
import { openPopupWithOriginBar } from "../popups/presentation/popup-origin-bar-window"
import {
  initiatingFrameUrl,
  requestBrowserExternalAppLaunch,
} from "../prompts/browser-external-app-launch"
import type { BrowserPagePromptTarget } from "../prompts/browser-page-prompts"

type PopupOwner = { tabId: string; rootGuestId: number }

/**
 * Orca 的 BrowserManager 在 Berth 里的对应：标签本身由 `electron/browser-manager.cjs` 管，
 * 这里只管网页开新窗口、转交其他应用，以及提问显示在哪个标签。
 * 弹窗策略取自 Orca（stablyai/orca，MIT）的 browser-manager-guest-popup-policy。
 */
class BrowserManager {
  private readonly popupOwners = new Map<number, PopupOwner>()
  private readonly tabBudgets = new Map<number, PageInitiatedTabBudget>()

  /** 标签里的网页；它开出的小窗口沿用同一套规则。 */
  attachGuest(guest: Electron.WebContents): void {
    const guestId = guest.id
    this.installPopupPolicy(guest)
    this.installExternalAppLinks(guest)
    guest.once("destroyed", () => {
      this.popupOwners.delete(guestId)
      this.tabBudgets.delete(guestId)
    })
  }

  resolvePagePromptTarget(
    guest: Electron.WebContents
  ): BrowserPagePromptTarget | null {
    const owner = this.ownerOf(guest.id)
    const renderer = getBrowserGuestHost().renderer()
    return owner && renderer
      ? {
          browserPageId: owner.tabId,
          renderer,
          standaloneWindow: owner.rootGuestId !== guest.id,
        }
      : null
  }

  requestExternalAppLaunch(
    guest: Electron.WebContents,
    rawUrl: string | undefined,
    requestingUrl: () => string | null,
    pageInitiated?: boolean
  ): boolean {
    return requestBrowserExternalAppLaunch({
      requester: guest,
      target: this.resolvePagePromptTarget(guest),
      rawUrl,
      requestingUrl,
      pageInitiated,
    })
  }

  private ownerOf(guestId: number): PopupOwner | null {
    const host = getBrowserGuestHost()
    const tabId = host.tabIdOf(guestId)
    if (tabId) return { tabId, rootGuestId: guestId }
    const owner = this.popupOwners.get(guestId)
    return owner && host.guestIdOf(owner.tabId) === owner.rootGuestId
      ? owner
      : null
  }

  /** `mailto:`、`zoommtg:` 之类的跳转：先问用户，再交给系统里的应用。 */
  private installExternalAppLinks(guest: Electron.WebContents): void {
    const guard = (
      event: Electron.Event<{ initiator?: Electron.WebFrameMain | null }>,
      url: string
    ): void => {
      // 网页自己生成的内容（人机验证、下载预览）用 blob:，不是别的应用的链接
      if (/^(about:blank|blob:https?:)/.test(url)) return
      if (getBrowserGuestHost().isUrlAllowed(url)) return
      event.preventDefault()
      this.requestExternalAppLaunch(
        guest,
        url,
        () => initiatingFrameUrl(event.initiator),
        Boolean(event.initiator)
      )
    }
    guest.on("will-navigate", guard)
    guest.on("will-redirect", (event, url, _inPlace, isMainFrame) => {
      if (isMainFrame) guard(event, url)
    })
  }

  private installPopupPolicy(guest: Electron.WebContents): void {
    const gesture = trackBrowserGuestInputGesture(guest)
    guest.once("destroyed", () => gesture.dispose())
    guest.on("did-create-window", (window) => {
      if (isRejectedNativeBrowserPopup(window)) return
      this.attachPopup(window.webContents, this.ownerOf(guest.id))
    })
    guest.setWindowOpenHandler(
      ({ url, frameName, disposition, postBody, features, referrer }) => {
        // Spend activation even on popups so it cannot fund a later tab.
        const observed = gesture.consume()
        if (
          normalizeExternalBrowserUrl(url) &&
          !getBrowserGuestHost().isUrlAllowed(url)
        ) {
          return { action: "deny" }
        }
        const request: NewBrowserTabPopupRequest = {
          url,
          frameName,
          disposition,
          postBody,
          features,
        }
        const noOpener = resolveGuestNoOpenerPopup({
          source: guest,
          gesture,
          ...request,
          referrer,
        })
        const externalUrl = normalizeExternalBrowserUrl(url)
        if (
          externalUrl &&
          isSystemBrowserChordPopupRequest(request, observed)
        ) {
          void shell.openExternal(externalUrl).catch((error: unknown) => {
            console.warn("[browser] could not open the system browser:", error)
          })
          return { action: "deny" }
        }
        if (
          !noOpener.preserveSandbox &&
          this.openNewTabPopup(
            guest,
            request,
            observed,
            noOpener.isGuestNoOpener ? null : undefined
          )
        ) {
          return { action: "deny" }
        }
        // Native popups must not target local files.
        if (this.ownerOf(guest.id) && normalizeBrowserPopupUrl(url) !== null) {
          return buildManagedGuestChildPopupResponse({
            guest,
            url,
            frameName,
            disposition,
            features,
            referrer,
            noOpener,
            // Only the desktop user's own click may bring a popup forward; agents and late opens wait.
            showWhenAppActive: observed?.byAgent !== false,
            hasOwner: () => this.ownerOf(guest.id) !== null,
            tryOpenAsTabWithoutOpener: (childOpener) =>
              this.openNewTabPopup(guest, request, observed, childOpener),
            createChildWindow: (options) =>
              this.createPopupWindow(guest, url, options),
          })
        }
        this.requestExternalAppLaunch(guest, url, () => referrer.url || null)
        return { action: "deny" }
      }
    )
  }

  /**
   * Answers a new-tab request as a tab; false leaves opener-dependent requests to a child window.
   * Once Chromium has created the child, pass its `childOpener`: only a child without one becomes a tab.
   */
  private openNewTabPopup(
    guest: Electron.WebContents,
    request: NewBrowserTabPopupRequest,
    observed: ObservedBrowserGuestGesture | null,
    childOpener?: Electron.WebFrameMain | null
  ): boolean {
    const owner = this.ownerOf(guest.id)
    const url = normalizeExternalBrowserUrl(request.url)
    if (
      !owner ||
      !url ||
      !shouldAnswerPopupAsBrowserTab(request, observed, childOpener, {
        allowNamedOpenerlessTab: childOpener === null,
      })
    ) {
      return false
    }
    // Scripted opens persist as tabs, so opens without observed input consume a budget.
    if (!observed && !this.tryConsumeTab(owner.rootGuestId)) return true
    getBrowserGuestHost().send("browser://open-tab", {
      url,
      background: request.disposition === "background-tab",
    })
    return true
  }

  private tryConsumeTab(rootGuestId: number): boolean {
    const budget =
      this.tabBudgets.get(rootGuestId) ?? createPageInitiatedTabBudget()
    this.tabBudgets.set(rootGuestId, budget)
    return budget.tryConsume(Date.now())
  }

  private attachPopup(
    contents: Electron.WebContents,
    owner: PopupOwner | null
  ): boolean {
    if (!owner) return false
    // 同一个窗口会先后经过 onCreated 与 did-create-window
    if (this.popupOwners.has(contents.id)) return true
    this.popupOwners.set(contents.id, owner)
    this.attachGuest(contents)
    getBrowserGuestHost().onPopup(contents)
    return true
  }

  private createPopupWindow(
    opener: Electron.WebContents,
    targetUrl: string,
    options: PopupChildWindowOptions
  ): Electron.WebContents {
    const popup = openPopupWithOriginBar(options, targetUrl, (contents) =>
      this.attachPopup(
        contents,
        opener.isDestroyed() || contents.session !== opener.session
          ? null
          : this.ownerOf(opener.id)
      )
    )
    // Close session-bearing popups with their owning guest to avoid orphan windows.
    const closeWithOpener = (): void => popup.close()
    opener.once("destroyed", closeWithOpener)
    popup.onClosed(() => {
      if (!opener.isDestroyed()) opener.off("destroyed", closeWithOpener)
    })
    return popup.contentWebContents
  }
}

export const browserManager = new BrowserManager()
