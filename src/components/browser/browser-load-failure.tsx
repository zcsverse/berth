"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import {
  browserCertificatePresentationLoadError,
  browserPage,
  matchBrowserCertificateFailure,
} from "@/lib/desktop/browser-page"
import { useBrowserPages } from "./browser-page-store"

/** Chromium 的网络错误码 → 说法；其余只报「打不开」和错误名。 */
function failureKind(code: number) {
  if (code <= -200 && code > -220) return "certificate" as const
  switch (code) {
    case -102:
      return "refused" as const
    case -105:
    case -137:
      return "dns" as const
    case -106:
      return "offline" as const
    case -7:
    case -118:
      return "timeout" as const
    case -100:
    case -101:
    case -103:
    case -324:
      return "reset" as const
    default:
      return "other" as const
  }
}

/** 整页打不开时盖在网页上。移植自 Orca（stablyai/orca，MIT）的 BrowserLoadFailureOverlay。 */
export function BrowserLoadFailure({
  tabId,
  onRetry,
}: {
  tabId: string
  onRetry: () => void
}) {
  const t = useTranslations("Browser.loadFailure")
  const loadError = useBrowserPages(({ loadErrors }) => loadErrors[tabId])
  const certificateFailure = useBrowserPages(
    ({ certificateFailures }) => certificateFailures[tabId]
  )
  const [proceeding, setProceeding] = useState(false)
  if (!loadError) return null

  const challenge = matchBrowserCertificateFailure({
    loadError,
    certificateFailure,
    expectedBrowserPageId: tabId,
    canProceed: true,
  })
  const error = browserCertificatePresentationLoadError(loadError, challenge)
  let host = error.validatedUrl
  try {
    host = new URL(error.validatedUrl).host
  } catch {
    // 地址本身不合法时原样显示
  }

  const proceed = async (challengeId: string) => {
    setProceeding(true)
    const result = await browserPage("proceedCertificate", {
      tabId,
      challengeId,
    }).catch(() => ({ ok: false }))
    setProceeding(false)
    // 证书换了或问得太久：重新加载，按新的情况再问
    if (!result.ok) onRetry()
  }

  return (
    <div className="absolute inset-0 z-20 overflow-y-auto bg-background">
      <div className="flex min-h-full items-center justify-center p-8">
        <div aria-live="polite" className="w-full max-w-md">
          <h2 className="text-base font-semibold text-balance [overflow-wrap:anywhere]">
            {t(failureKind(error.code), { host })}
          </h2>
          <p className="mt-2 font-mono text-xs text-muted-foreground">
            {error.description.replace(/^net::/, "")}
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={proceeding} onClick={onRetry}>
              {t("retry")}
            </Button>
            {challenge && (
              <Button
                size="sm"
                variant="ghost"
                disabled={proceeding}
                onClick={() => void proceed(challenge.challengeId)}
              >
                {t("proceed")}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
