import type { MouseEvent } from "react"
import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Close a tab when it is middle-clicked, matching the browser/editor
 * convention. Wire this to a tab element's `onMouseDown`. Only the middle
 * button (`event.button === 1`) acts; left-click select and right-click context
 * menus fall through untouched. `preventDefault()` suppresses the default
 * middle-button behaviour (autoscroll on Windows, primary-selection paste on
 * Linux/X11).
 */
export function handleMiddleClickClose(
  event: MouseEvent,
  onClose: () => void
): void {
  if (event.button !== 1) return
  event.preventDefault()
  onClose()
}

/**
 * Legacy clipboard copy: a hidden `<textarea>` + `document.execCommand("copy")`.
 * Works in non-secure contexts (HTTP over LAN) where the async Clipboard API is
 * unavailable. Returns whether the copy succeeded.
 */
function legacyCopyText(text: string): boolean {
  try {
    const textarea = document.createElement("textarea")
    textarea.value = text
    textarea.setAttribute("readonly", "")
    textarea.setAttribute("aria-hidden", "true")
    textarea.style.position = "absolute"
    textarea.style.left = "-9999px"
    textarea.style.top = `${window.pageYOffset || document.documentElement.scrollTop}px`
    textarea.style.opacity = "0"
    textarea.style.pointerEvents = "none"
    const selectionApi = document.getSelection()
    const previousRange =
      selectionApi && selectionApi.rangeCount > 0
        ? selectionApi.getRangeAt(0).cloneRange()
        : null
    document.body.appendChild(textarea)
    textarea.focus({ preventScroll: true })
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    let ok = false
    try {
      ok = document.execCommand("copy")
    } catch {
      ok = false
    }
    textarea.remove()
    if (previousRange) {
      try {
        const selection = document.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(previousRange)
      } catch {
        // restoring the prior page selection is best-effort
      }
    }
    return ok
  } catch {
    return false
  }
}

/**
 * Write text to the clipboard. Falls back to `legacyCopyText` when the async
 * Clipboard API is unavailable (non-secure contexts such as HTTP over LAN).
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof window === "undefined") return false
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // fall through to legacy path
    }
  }
  return legacyCopyText(text)
}

/**
 * Copy text to the clipboard from inside a Radix menu item
 * (`ContextMenuItem` / `DropdownMenuItem`).
 *
 * Radix menus trap focus while open. `copyTextToClipboard`'s fallback (hidden
 * textarea + `execCommand`, used in non-secure contexts such as the web build
 * served over HTTP/LAN where `navigator.clipboard` is unavailable) must focus
 * that textarea, which the focus trap steals back — so a copy fired straight
 * from `onSelect`/`onClick` silently fails in the web build. Deferring to the
 * next tick lets the menu close and release focus first, then the write
 * succeeds. Plain buttons aren't focus-trapped — call `copyTextToClipboard`
 * directly there. Resolves once the deferred write completes.
 */
export function copyTextFromMenu(text: string): Promise<boolean> {
  return new Promise((resolve) => {
    setTimeout(() => {
      void copyTextToClipboard(text).then(resolve)
    }, 0)
  })
}

/**
 * Install a `navigator.clipboard.writeText` fallback for non-secure contexts.
 *
 * The web build served over plain HTTP/LAN is not a secure context, so
 * `navigator.clipboard` is undefined. Third-party components that call
 * `navigator.clipboard.writeText` directly with no fallback of their own —
 * notably Streamdown's code-block copy button (`data-streamdown="code-block"`)
 * and its link-safety dialog — then silently fail. Backing `writeText` with the
 * legacy `execCommand` path makes those copies work. Idempotent, and a no-op
 * when the native async Clipboard API is present (secure contexts, desktop
 * Electron) or when run off the client. Call once on client startup.
 */
export function installClipboardFallback(): void {
  if (typeof navigator === "undefined" || typeof document === "undefined") {
    return
  }
  // navigator.clipboard is undefined at runtime in non-secure contexts even
  // though the DOM types claim it is always present, so guard with typeof.
  if (typeof navigator.clipboard?.writeText === "function") return

  const writeText = (text: string): Promise<void> =>
    legacyCopyText(text)
      ? Promise.resolve()
      : Promise.reject(new Error("Copy command failed"))

  // A clipboard object exists but lacks writeText: augment it in place so any
  // other methods it carries (e.g. readText) are preserved.
  if (navigator.clipboard) {
    try {
      Object.defineProperty(navigator.clipboard, "writeText", {
        configurable: true,
        value: writeText,
      })
      return
    } catch {
      // fall through to defining a fresh clipboard object
    }
  }

  try {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
  } catch {
    // navigator.clipboard is a non-configurable getter here; nothing we can do.
  }
}

/**
 * Generate a UUID v4. Uses `crypto.randomUUID()` when available (secure
 * contexts), otherwise falls back to `crypto.getRandomValues()`.
 */
export function randomUUID(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID()
  }
  // Fallback for non-secure contexts (HTTP over LAN)
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  // Set version 4 and variant bits
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** 纯 JS SHA-256 兜底（供纯 HTTP 非安全上下文下 `crypto.subtle` 不可用时使用）。 */
export function sha256HexFallback(bytes: Uint8Array): string {
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000)
  const bitLenLo = (bytes.length * 8) >>> 0
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, bitLenHi, false)
  view.setUint32(paddedLen - 4, bitLenLo, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3)
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7

    for (let i = 0; i < 64; i += 1) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("")
}

/** 计算字节序列的 SHA-256 十六进制摘要；安全上下文优先走 WebCrypto，纯 HTTP 下自动走纯 JS 兜底。 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.subtle?.digest === "function"
  ) {
    const digest = await crypto.subtle.digest("SHA-256", bytes)
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0")
    ).join("")
  }
  return sha256HexFallback(bytes)
}

/**
 * 这次按键是在操作输入法（选词、确认），不是给界面的。
 * Safari 确认候选词的回车在组字结束之后才到，`isComposing` 已是 false，只能靠 229 认。
 */
export function isImeKey(event: {
  keyCode: number
  nativeEvent: { isComposing: boolean }
}): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}
