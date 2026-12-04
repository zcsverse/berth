"use client"

import { useCallback, useEffect, useState } from "react"
import { Copy, Loader2, Wifi, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { getRemoteAccess, updateRemoteAccess } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import type { RemoteAccessSettings, RemoteAccessStatus } from "@/lib/types"
import { copyTextToClipboard } from "@/lib/utils"

/** Settings → 高级 → 远程访问：用户填写监听地址、访问密码与 HTTPS 证书，保存即重新监听。 */
export function RemoteAccessSettingsSection() {
  const t = useTranslations("SystemSettings.remote")
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null)
  // 末尾恒有一个空行，填了就是新地址。
  const [drafts, setDrafts] = useState<string[]>([""])
  const [password, setPassword] = useState("")
  const [cert, setCert] = useState({ certPath: "", keyPath: "" })
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const show = useCallback((next: RemoteAccessStatus) => {
    setStatus(next)
    setDrafts([...next.settings.addresses, ""])
    setCert({
      certPath: next.settings.certPath,
      keyPath: next.settings.keyPath,
    })
  }, [])

  useEffect(() => {
    getRemoteAccess()
      .then(show)
      .catch((err) => setLoadError(toErrorMessage(err)))
  }, [show])

  const save = async (
    changes: Partial<RemoteAccessSettings>,
    nextPassword?: string
  ) => {
    if (!status) return false
    setSaving(true)
    try {
      show(
        await updateRemoteAccess(
          { ...status.settings, ...changes },
          nextPassword
        )
      )
      return true
    } catch (err) {
      toast.error(t("saveFailed", { message: toErrorMessage(err) }))
      return false
    } finally {
      setSaving(false)
    }
  }

  const filled = (list: string[]) =>
    list.map((a) => a.trim()).filter((a) => a !== "")

  const saveAddresses = (list: string[]) => {
    if (!status) return
    const next = filled(list)
    if (next.join("\n") !== status.settings.addresses.join("\n")) {
      void save({ addresses: next })
    }
  }

  const savePassword = async (value: string) => {
    if (!status) return
    if (await save({ addresses: filled(drafts) }, value)) setPassword("")
  }

  // 证书与私钥成对：两个都填了（或都清空）才保存。
  const saveCertificate = () => {
    if (!status) return
    const next = {
      certPath: cert.certPath.trim(),
      keyPath: cert.keyPath.trim(),
    }
    const changed =
      next.certPath !== status.settings.certPath ||
      next.keyPath !== status.settings.keyPath
    if (changed && !next.certPath === !next.keyPath) void save(next)
  }

  // 证书签给主机名：按主机名打开，按 IP 打开会证书不符。
  // 按证书主机名列：多个监听地址同端口时会得到同一个网址，去重
  const urls = status
    ? [
        ...new Set(
          status.listening.flatMap((addr) => {
            const port = addr.slice(addr.lastIndexOf(":") + 1)
            return status.hostnames.length > 0
              ? status.hostnames.map((host) => `https://${host}:${port}/`)
              : [`https://${addr}/`]
          })
        ),
      ]
    : []

  const copy = async (url: string) => {
    if (await copyTextToClipboard(url)) toast.success(t("copied"))
  }

  return (
    <section className="rounded-xl border bg-card p-4 space-y-4">
      <div className="flex items-center gap-2">
        <Wifi className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold">{t("title")}</h2>
      </div>

      <p className="text-xs text-muted-foreground leading-5">
        {t("description")}
      </p>

      {loadError && (
        <div className="rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-400">
          {loadError}
        </div>
      )}

      {!status && !loadError && (
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      )}

      {status && (
        <>
          <div className="space-y-2">
            <label
              htmlFor="remote-access-password"
              className="text-xs font-medium text-muted-foreground"
            >
              {t("password")}
            </label>
            <div className="flex items-center gap-2">
              <Input
                id="remote-access-password"
                type="password"
                autoComplete="new-password"
                className="max-w-64"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && password) void savePassword(password)
                }}
                placeholder={
                  status.hasPassword ? t("passwordSet") : t("passwordUnset")
                }
                disabled={saving}
              />
              <Button
                size="sm"
                onClick={() => void savePassword(password)}
                disabled={saving || !password}
              >
                {t("savePassword")}
              </Button>
              {status.hasPassword && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void savePassword("")}
                  disabled={saving}
                >
                  {t("clearPassword")}
                </Button>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">
              {t("certificate")}
            </p>
            {(["certPath", "keyPath"] as const).map((field) => (
              <Input
                key={field}
                className="max-w-96"
                aria-label={t(field)}
                placeholder={t(field)}
                value={cert[field]}
                onChange={(e) =>
                  setCert((current) => ({
                    ...current,
                    [field]: e.target.value,
                  }))
                }
                onBlur={saveCertificate}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur()
                }}
                disabled={saving}
              />
            ))}
          </div>

          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">
              {t("addresses")}
            </p>
            {drafts.map((draft, index) => {
              const last = index === drafts.length - 1
              return (
                <div key={index} className="flex items-center gap-2">
                  <Input
                    className="max-w-64"
                    aria-label={t("addresses")}
                    value={draft}
                    onChange={(e) => {
                      const next = drafts.map((d, i) =>
                        i === index ? e.target.value : d
                      )
                      setDrafts(last && e.target.value ? [...next, ""] : next)
                    }}
                    onBlur={() => saveAddresses(drafts)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur()
                    }}
                    placeholder={
                      last
                        ? t("addressPlaceholder", { port: status.defaultPort })
                        : undefined
                    }
                    disabled={saving}
                  />
                  {!last && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-6"
                      onClick={() =>
                        saveAddresses(drafts.filter((_, i) => i !== index))
                      }
                      disabled={saving}
                      aria-label={t("remove")}
                      title={t("remove")}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              )
            })}
            <p className="text-[11px] text-muted-foreground">
              {t("addressHint", { port: status.defaultPort })}
            </p>
          </div>

          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">
              {t("urls")}
            </p>
            {!status.hasPassword ? (
              <p className="text-xs text-muted-foreground">
                {t("needPassword")}
              </p>
            ) : !status.settings.certPath ? (
              <p className="text-xs text-muted-foreground">
                {t("needCertificate")}
              </p>
            ) : status.listening.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("off")}</p>
            ) : (
              urls.map((url) => {
                return (
                  <div key={url} className="flex items-center gap-2 text-sm">
                    <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                      {url}
                    </code>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-6"
                      onClick={() => void copy(url)}
                      aria-label={t("copy")}
                      title={t("copy")}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                )
              })
            )}
            {status.errors.map((error) => (
              <p key={error.address} className="text-[11px] text-destructive">
                {t("bindFailed", error)}
              </p>
            ))}
          </div>
        </>
      )}
    </section>
  )
}
