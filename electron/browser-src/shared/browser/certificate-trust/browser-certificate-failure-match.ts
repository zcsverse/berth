import type {
  BrowserCertificateFailure,
  BrowserLoadError,
} from "../workspaces/browser-workspace-types"
import { normalizeCertificateError } from "./browser-certificate-errors"

/** The host's certificate challenge when it is the one this failure shows and can be proceeded past; desktop and phone share the rule. */
export function matchBrowserCertificateFailure(args: {
  loadError: BrowserLoadError
  certificateFailure?: BrowserCertificateFailure | null
  expectedBrowserPageId?: string | null
  canProceed: boolean
}): BrowserCertificateFailure | null {
  const { loadError, certificateFailure, expectedBrowserPageId, canProceed } =
    args
  const errorMatchesChallenge = Boolean(
    certificateFailure &&
    (loadError.code === -1 ||
      (loadError.code === certificateFailure.errorCode &&
        normalizeCertificateError(certificateFailure.error) ===
          normalizeCertificateError(loadError.description)))
  )
  if (
    !canProceed ||
    !certificateFailure?.canProceed ||
    !expectedBrowserPageId ||
    certificateFailure.browserPageId !== expectedBrowserPageId ||
    certificateFailure.errorCode !== -202 ||
    !errorMatchesChallenge
  ) {
    return null
  }
  try {
    return new URL(loadError.validatedUrl).origin === certificateFailure.origin
      ? certificateFailure
      : null
  } catch {
    return null
  }
}

/** Chromium can replace the certificate code with -1 after the host captured the exact challenge; show the challenge's. */
export function browserCertificatePresentationLoadError(
  loadError: BrowserLoadError,
  match: BrowserCertificateFailure | null
): BrowserLoadError {
  return match && loadError.code === -1
    ? {
        ...loadError,
        code: match.errorCode ?? loadError.code,
        description: match.error,
      }
    : loadError
}
