import { create } from "zustand"
import type {
  BrowserPasswordFieldBlurEvent,
  BrowserPasswordFieldFocusEvent,
  BrowserPasswordSavePrompt,
} from "@/lib/desktop/browser-passwords"
import { subscribe } from "@/lib/platform"

/**
 * 每个网页当前的密码提示：待回答的保存提议、正聚焦的登录框。
 * 移植自 Orca（stablyai/orca，MIT）的 browser-password-page-store。
 */
type PageState = {
  savePrompt?: BrowserPasswordSavePrompt
  focusedField?: BrowserPasswordFieldFocusEvent
  /** 填充列表出现的时刻（`performance.now()`）。 */
  shownAt?: number
}

const usePages = create<Record<string, PageState>>(() => ({}))

function update(tabId: string, patch: PageState): void {
  usePages.setState((pages) => ({ [tabId]: { ...pages[tabId], ...patch } }))
}

let installed = false

/** 全应用只订阅一次：切 Tab、分屏时视图会重挂，保存提议不能跟着丢。 */
export function installBrowserPasswordEvents(): void {
  if (installed) return
  installed = true
  const on = <T>(event: string, handler: (payload: T) => void) =>
    void subscribe<T>(event, handler).catch((error) =>
      console.warn("[BrowserPasswords] subscribe failed", event, error)
    )
  on<BrowserPasswordSavePrompt>("browser://password-save-prompt", (prompt) =>
    update(prompt.tabId, { savePrompt: prompt })
  )
  on<{ promptId: string }>(
    "browser://password-save-prompt-closed",
    ({ promptId }) => {
      for (const [tabId, page] of Object.entries(usePages.getState())) {
        if (page.savePrompt?.promptId === promptId)
          clearBrowserPasswordSavePrompt(tabId)
      }
    }
  )
  on<BrowserPasswordFieldFocusEvent>(
    "browser://password-field-focus",
    (field) => {
      const page = usePages.getState()[field.tabId]
      update(field.tabId, {
        focusedField: field,
        shownAt:
          page?.focusedField?.fieldToken === field.fieldToken
            ? page.shownAt
            : performance.now(),
      })
    }
  )
  on<BrowserPasswordFieldBlurEvent>(
    "browser://password-field-blur",
    ({ tabId, fieldToken }) => {
      const page = usePages.getState()[tabId]
      if (page?.focusedField?.fieldToken === fieldToken)
        clearBrowserPasswordField(tabId)
    }
  )
}

export function useBrowserPasswordPage(tabId: string): PageState | undefined {
  return usePages((pages) => pages[tabId])
}

export function clearBrowserPasswordField(tabId: string): void {
  update(tabId, { focusedField: undefined })
}

export function clearBrowserPasswordSavePrompt(tabId: string): void {
  update(tabId, { savePrompt: undefined })
}

/** 列表刚出现的半秒内不认点击，与 Chrome 一致：防止网页骗用户点到弹出的列表。 */
const FILL_CLICK_GUARD_MS = 500

export function isBrowserPasswordFillClickAllowed(tabId: string): boolean {
  const shownAt = usePages.getState()[tabId]?.shownAt
  return (
    shownAt !== undefined && performance.now() - shownAt >= FILL_CLICK_GUARD_MS
  )
}
