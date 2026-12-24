export type BrowserLoadError = {
  code: number
  description: string
  validatedUrl: string
}

export type BrowserCertificateFailure = {
  challengeId: string
  browserPageId: string
  errorCode: number | null
  error: string
  origin: string
  displayHost: string
  canProceed: boolean
  observedAt: number
}

export type BrowserCertificateProceedFailureReason =
  | "expired"
  | "changed"
  | "ineligible"
  | "missing"
  | "navigated"

export type BrowserCertificateProceedResult =
  | { ok: true }
  | { ok: false; reason: BrowserCertificateProceedFailureReason }

export type BrowserSessionProfileSource = {
  browserFamily:
    | "chrome"
    | "chromium"
    | "brave"
    | "arc"
    | "edge"
    | "comet"
    | "helium"
    | "vivaldi"
}

export type LinuxCookieKeyFailure =
  | "secret-tool-missing"
  | "keyring-locked"
  | "key-unavailable"
