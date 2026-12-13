"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Download, RefreshCw, Trash2, Upload } from "lucide-react"
import { useSharedProviders } from "@/lib/hub-providers"
import type { ModelProviderInfo } from "@/lib/types"
import { toErrorMessage } from "@/lib/app-error"

interface HubSharedProvidersSectionProps {
  localProviders: ModelProviderInfo[]
  onApplied: () => void | Promise<void>
}

/**
 * 模型服务商设置页中的 Hub 加密同步区。
 *
 * 未配置 Hub 时返回 `null`；前端不接触明文加密细节，也不展示任何明文 API Key。
 */
export function HubSharedProvidersSection({
  localProviders,
  onApplied,
}: HubSharedProvidersSectionProps) {
  const t = useTranslations("HubSync")
  const {
    status,
    canWrite,
    providers,
    publishLocalProvider,
    applySharedProvider,
    deleteSharedProvider,
    refresh,
  } = useSharedProviders()

  const [selectedLocalId, setSelectedLocalId] = useState<string>("")
  const [passphrase, setPassphrase] = useState("")
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  if (!status?.configured) return null

  const publishable = localProviders.filter((p) => p.kind === "custom")
  const activeLocalId =
    selectedLocalId || (publishable[0] ? String(publishable[0].id) : "")

  const handlePublish = async () => {
    const id = Number(activeLocalId)
    if (!Number.isFinite(id) || id <= 0 || !passphrase.trim()) return
    setBusyId("publish")
    setError(null)
    try {
      const res = await publishLocalProvider({
        providerId: id,
        passphrase,
      })
      if (res.status === "conflict") {
        setError(t("conflict", { rev: res.conflict.current_rev }))
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleApply = async (sharedId: string) => {
    if (!passphrase.trim()) return
    setBusyId(`apply:${sharedId}`)
    setError(null)
    try {
      await applySharedProvider({
        id: sharedId,
        passphrase,
      })
      await onApplied()
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className="mt-4 border-t border-border/60 pt-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">
            {t("sharedProviders")}
          </span>
          {!status.online ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {t("offline")} · {t("readonly")}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder={t("passphrase")}
            aria-label={t("passphrase")}
            className="h-7 w-36 rounded border border-border bg-background px-2 text-xs text-foreground"
          />
          {publishable.length > 0 ? (
            <>
              <select
                value={activeLocalId}
                onChange={(e) => setSelectedLocalId(e.target.value)}
                aria-label={t("selectLocalProvider")}
                disabled={!canWrite || busyId !== null}
                className="h-7 max-w-[160px] rounded border border-border bg-background px-2 text-xs text-foreground disabled:opacity-50"
              >
                {publishable.map((provider) => (
                  <option key={provider.id} value={String(provider.id)}>
                    {provider.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={
                  !canWrite ||
                  busyId !== null ||
                  !activeLocalId ||
                  !passphrase.trim()
                }
                onClick={() => void handlePublish()}
                className="inline-flex h-7 items-center gap-1 rounded border border-border bg-background px-2 text-xs text-foreground hover:bg-accent disabled:opacity-50"
              >
                <Upload className="h-3 w-3" />
                {t("publish")}
              </button>
            </>
          ) : null}
          <button
            type="button"
            disabled={busyId !== null}
            onClick={() => {
              setBusyId("refresh")
              setError(null)
              void refresh()
                .catch((err) => setError(toErrorMessage(err)))
                .finally(() => setBusyId(null))
            }}
            aria-label={t("refresh")}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="mb-2 rounded border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      {providers.length > 0 ? (
        <ul className="divide-y divide-border/50 border-t border-border/50">
          {providers.map((provider) => (
            <li
              key={provider.id}
              className="flex items-center justify-between gap-2 py-1.5 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium text-foreground">
                  {provider.name}
                </span>
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {provider.providerType}
                </span>
                {provider.baseUrl ? (
                  <span className="truncate font-mono text-[11px] text-muted-foreground">
                    {provider.baseUrl}
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={busyId !== null || !passphrase.trim()}
                  onClick={() => void handleApply(provider.id)}
                  className="inline-flex h-6 items-center gap-1 rounded px-2 text-xs text-foreground hover:bg-accent disabled:opacity-40"
                >
                  <Download className="h-3 w-3" />
                  {t("apply")}
                </button>
                <button
                  type="button"
                  disabled={!canWrite || busyId !== null}
                  onClick={() => {
                    setBusyId(`del:${provider.id}`)
                    setError(null)
                    void deleteSharedProvider({
                      id: provider.id,
                      baseRev: provider.revision,
                    })
                      .then((res) => {
                        if (res.status === "conflict") {
                          setError(
                            t("conflict", { rev: res.conflict.current_rev })
                          )
                        }
                      })
                      .catch((err) => setError(toErrorMessage(err)))
                      .finally(() => setBusyId(null))
                  }}
                  aria-label={t("delete")}
                  className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-destructive disabled:opacity-40"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
