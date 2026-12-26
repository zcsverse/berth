"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Loader2,
  QrCode,
  ShieldAlert,
  Trash2,
  Wifi,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import {
  createRemotePairing,
  getRemoteAccess,
  revokeAllRemoteSessions,
  revokeRemoteSession,
  updateRemoteAccess,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { encodeQrSvgPath } from "@/lib/qr-svg"
import type {
  NetworkInterfaceKind,
  RemoteAccessSettings,
  RemoteAccessStatus,
  RemotePairingInfo,
} from "@/lib/types"
import { copyTextToClipboard } from "@/lib/utils"
import {
  isRemoteBrowser,
  setRemoteLiteMode,
  useRemoteLiteMode,
} from "@/lib/transport"

function interfaceTagKey(kind: NetworkInterfaceKind) {
  if (kind === "tailscale") return "interfaceTailscale" as const
  if (kind === "lan") return "interfaceLan" as const
  return "interfaceAll" as const
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

/** Settings → 高级 → 远程访问：支持免证书纯 HTTP、网卡探测、一次性配对二维码、设备会话管理与可选自定义 TLS 证书。 */
export function RemoteAccessSettingsSection() {
  const t = useTranslations("SystemSettings.remote")
  const remoteBrowser = isRemoteBrowser()
  const remoteLite = useRemoteLiteMode()
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null)
  const [drafts, setDrafts] = useState<string[]>([""])
  const [password, setPassword] = useState("")
  const [cert, setCert] = useState({ certPath: "", keyPath: "" })
  const [certExpanded, setCertExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [pairing, setPairing] = useState<RemotePairingInfo | null>(null)
  const [pairingBusy, setPairingBusy] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const show = useCallback((next: RemoteAccessStatus) => {
    setStatus(next)
    setDrafts([...next.settings.addresses, ""])
    setCert({
      certPath: next.settings.certPath,
      keyPath: next.settings.keyPath,
    })
    if (next.settings.certPath || next.settings.keyPath) {
      setCertExpanded(true)
    }
  }, [])

  const refresh = useCallback(async () => {
    const next = await getRemoteAccess()
    show(next)
  }, [show])

  useEffect(() => {
    refresh().catch((err) => setLoadError(toErrorMessage(err)))
  }, [refresh])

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

  const toggleInterfaceIp = (ip: string) => {
    if (!status) return
    const current = status.settings.addresses
    const exists = current.some(
      (addr) => addr === ip || addr.startsWith(`${ip}:`)
    )
    const next = exists
      ? current.filter((addr) => addr !== ip && !addr.startsWith(`${ip}:`))
      : [...current, ip]
    void save({ addresses: next })
  }

  const savePassword = async (value: string) => {
    if (!status) return
    if (await save({ addresses: filled(drafts) }, value)) {
      setPassword("")
      setPairing(null)
    }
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

  const tlsEnabled = Boolean(
    status?.tlsEnabled ??
    (status?.settings.certPath && status?.settings.keyPath)
  )

  const urls = useMemo(() => {
    if (!status) return []
    const scheme = tlsEnabled ? "https" : "http"
    return [
      ...new Set(
        status.listening.flatMap((addr) => {
          const port = addr.slice(addr.lastIndexOf(":") + 1)
          return tlsEnabled && status.hostnames.length > 0
            ? status.hostnames.map((host) => `${scheme}://${host}:${port}/`)
            : [`${scheme}://${addr}/`]
        })
      ),
    ]
  }, [status, tlsEnabled])

  const copy = async (text: string) => {
    if (await copyTextToClipboard(text)) {
      setCopiedKey(text)
      setTimeout(() => {
        setCopiedKey((current) => (current === text ? null : current))
      }, 1500)
    }
  }

  const handleGeneratePairing = async () => {
    setPairingBusy(true)
    try {
      setPairing(await createRemotePairing())
    } catch (err) {
      toast.error(t("saveFailed", { message: toErrorMessage(err) }))
    } finally {
      setPairingBusy(false)
    }
  }

  const handleRevoke = async (sessionId: string) => {
    setRevokingId(sessionId)
    try {
      await revokeRemoteSession(sessionId)
      await refresh()
    } catch (err) {
      toast.error(t("saveFailed", { message: toErrorMessage(err) }))
    } finally {
      setRevokingId(null)
    }
  }

  const handleRevokeAll = async () => {
    setRevokingId("__all__")
    try {
      await revokeAllRemoteSessions()
      await refresh()
    } catch (err) {
      toast.error(t("saveFailed", { message: toErrorMessage(err) }))
    } finally {
      setRevokingId(null)
    }
  }

  const primaryPairUrl = pairing?.urls[0] ?? null
  const qrData = useMemo(
    () => (primaryPairUrl ? encodeQrSvgPath(primaryPairUrl) : null),
    [primaryPairUrl]
  )

  // 没设密码时宿主不监听，开关跟着实际状态走
  const hasPassword = status?.hasPassword ?? false
  const enabled = hasPassword && (status?.settings.enabled ?? true)
  const interfaces = status?.interfaces ?? []
  const sessions = status?.sessions ?? []

  return (
    <section className="rounded-xl border bg-card p-4 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Wifi className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold">{t("title")}</h2>
        </div>
        {status && (
          <Switch
            aria-label={t("enabled")}
            checked={enabled}
            disabled={saving || !hasPassword}
            onCheckedChange={(checked) => void save({ enabled: checked })}
          />
        )}
      </div>

      {remoteBrowser && (
        <div className="flex items-center justify-between gap-2 border-t pt-3">
          <span className="text-xs font-medium">{t("liteMode")}</span>
          <Switch
            aria-label={t("liteMode")}
            checked={remoteLite}
            onCheckedChange={(checked) => setRemoteLiteMode(checked)}
          />
        </div>
      )}

      {loadError && (
        <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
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

          {interfaces.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">
                {t("interfaces")}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {interfaces.map((iface) => {
                  const selected = status.settings.addresses.some(
                    (addr) =>
                      addr === iface.ip || addr.startsWith(`${iface.ip}:`)
                  )
                  return (
                    <Button
                      key={iface.ip}
                      type="button"
                      size="sm"
                      variant={selected ? "secondary" : "outline"}
                      className="h-7 gap-1.5 px-2.5 text-xs font-mono"
                      disabled={saving}
                      onClick={() => toggleInterfaceIp(iface.ip)}
                    >
                      <span className="font-sans text-[11px] text-muted-foreground">
                        [{t(interfaceTagKey(iface.kind))}]
                      </span>
                      <span>{iface.ip}</span>
                    </Button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">
              {t("addresses")}
            </p>
            {drafts.map((draft, index) => {
              const last = index === drafts.length - 1
              return (
                <div key={index} className="flex items-center gap-2">
                  <Input
                    className="max-w-64 font-mono text-xs"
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
          </div>

          {(urls.length > 0 || status.errors.length > 0) && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <p className="text-xs font-medium text-muted-foreground">
                  {t("urls")}
                </p>
                {status.publicHttpWarning && (
                  <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-500">
                    <AlertTriangle className="h-3 w-3" />
                    {t("publicHttpWarning")}
                  </span>
                )}
              </div>
              {urls.map((url) => (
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
                    {copiedKey === url ? (
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </div>
              ))}
              {status.errors.map((error) => (
                <p key={error.address} className="text-[11px] text-destructive">
                  {t("bindFailed", error)}
                </p>
              ))}
            </div>
          )}

          {urls.length > 0 && (
            <div className="space-y-2 border-t pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <QrCode className="h-3.5 w-3.5" />
                  {t("pair")}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleGeneratePairing()}
                  disabled={pairingBusy}
                >
                  {pairingBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    t("createPair")
                  )}
                </Button>
              </div>
              {primaryPairUrl && (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                  {qrData && (
                    <div className="shrink-0 rounded-md border bg-white p-2">
                      <svg
                        role="img"
                        aria-label={t("pairQr")}
                        viewBox={`0 0 ${qrData.viewBox} ${qrData.viewBox}`}
                        className="h-32 w-32"
                        shapeRendering="crispEdges"
                      >
                        <rect
                          width={qrData.viewBox}
                          height={qrData.viewBox}
                          fill="#ffffff"
                        />
                        <path d={qrData.path} fill="#000000" />
                      </svg>
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex items-center gap-1.5">
                      <code className="block truncate rounded bg-muted px-2 py-1 text-xs">
                        {primaryPairUrl}
                      </code>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 shrink-0"
                        onClick={() => void copy(primaryPairUrl)}
                        aria-label={t("copy")}
                        title={t("copy")}
                      >
                        {copiedKey === primaryPairUrl ? (
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      {t("pairExpires")}
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {sessions.length > 0 && (
            <div className="space-y-2 border-t pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <KeyRound className="h-3.5 w-3.5" />
                  {t("sessions")}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 text-xs text-destructive hover:text-destructive"
                  disabled={revokingId !== null}
                  onClick={() => void handleRevokeAll()}
                >
                  {t("revokeAll")}
                </Button>
              </div>
              <div className="divide-y rounded-md border">
                {sessions.map((session) => (
                  <div
                    key={session.id}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs"
                  >
                    <div className="min-w-0 flex items-center gap-2 truncate">
                      <span className="font-medium truncate">
                        {session.deviceName}
                      </span>
                      <span className="font-mono text-muted-foreground">
                        {session.remoteIp}
                      </span>
                      <span className="text-muted-foreground">
                        {formatTime(session.lastActiveAt)}
                      </span>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-xs text-destructive hover:text-destructive"
                      disabled={revokingId !== null}
                      onClick={() => void handleRevoke(session.id)}
                    >
                      <Trash2 className="mr-1 h-3 w-3" />
                      {t("revoke")}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="border-t pt-3">
            <button
              type="button"
              className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
              onClick={() => setCertExpanded((v) => !v)}
              aria-expanded={certExpanded}
            >
              {certExpanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              <ShieldAlert className="h-3.5 w-3.5" />
              <span>{t("advancedCertificate")}</span>
            </button>
            {certExpanded && (
              <div className="mt-2 space-y-2">
                {(["certPath", "keyPath"] as const).map((field) => (
                  <Input
                    key={field}
                    className="max-w-96 font-mono text-xs"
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
            )}
          </div>
        </>
      )}
    </section>
  )
}
