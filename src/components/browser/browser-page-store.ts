import { create } from "zustand"
import type {
  BrowserCertificateFailure,
  BrowserLoadError,
  BrowserPagePromptRequest,
} from "@/lib/desktop/browser-page"
import { subscribe } from "@/lib/platform"

/**
 * 网页等用户回答的提问（权限、登录框、打开其他应用）与打不开的原因。
 * 切 Tab、分屏时视图会重挂，所以放在这里；没显示的标签回来后再问。
 */
export const useBrowserPages = create<{
  prompts: BrowserPagePromptRequest[]
  loadErrors: Record<string, BrowserLoadError | null>
  certificateFailures: Record<string, BrowserCertificateFailure | null>
}>(() => ({ prompts: [], loadErrors: {}, certificateFailures: {} }))

export function removeBrowserPagePrompt(requestId: string): void {
  useBrowserPages.setState(({ prompts }) => ({
    prompts: prompts.filter((prompt) => prompt.requestId !== requestId),
  }))
}

let installed = false

export function installBrowserPageEvents(): void {
  if (installed) return
  installed = true
  const on = <T>(event: string, handler: (payload: T) => void) =>
    void subscribe<T>(event, handler).catch((error) =>
      console.warn("[BrowserPages] subscribe failed", event, error)
    )
  on<BrowserPagePromptRequest>("browser://page-prompt", (prompt) =>
    useBrowserPages.setState(({ prompts }) => ({
      prompts: [...prompts, prompt],
    }))
  )
  on<{ requestId: string }>("browser://page-prompt-closed", ({ requestId }) =>
    removeBrowserPagePrompt(requestId)
  )
  on<{ tabId: string; error: BrowserLoadError | null }>(
    "browser://load-error",
    ({ tabId, error }) =>
      useBrowserPages.setState(({ loadErrors }) => ({
        loadErrors: { ...loadErrors, [tabId]: error },
      }))
  )
  on<{ tabId: string; failure: BrowserCertificateFailure | null }>(
    "browser://certificate-failure",
    ({ tabId, failure }) =>
      useBrowserPages.setState(({ certificateFailures }) => ({
        certificateFailures: { ...certificateFailures, [tabId]: failure },
      }))
  )
}
