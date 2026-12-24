"use client"

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  BROWSER_SITE_PERMISSIONS,
  browserExternalAppPermissionScheme,
  browserPage,
  browserSiteName,
  isBrowserExternalAppPermission,
  isBrowserSitePermissionDecision,
  type BrowserSitePermissionEntry,
  type BrowserSitePermissionKey,
} from "@/lib/desktop/browser-page"
import { toast } from "@/lib/notify"

/** 记住的网站权限。移植自 Orca（stablyai/orca，MIT）的 BrowserSitePermissionsSetting。 */
export function BrowserSitePermissionsSettings() {
  const t = useTranslations("BrowserSitePermissionsSettings")
  const [entries, setEntries] = useState<BrowserSitePermissionEntry[]>([])

  useEffect(() => {
    let disposed = false
    void browserPage("sitePermissions", {})
      .then((next) => !disposed && setEntries(next))
      .catch((error) => console.warn("[BrowserPages] load failed", error))
    return () => {
      disposed = true
    }
  }, [])

  if (entries.length === 0) return null

  const change = (
    origin: string,
    permission: BrowserSitePermissionKey,
    value: string
  ) =>
    void browserPage("setSitePermission", {
      origin,
      permission,
      decision: isBrowserSitePermissionDecision(value) ? value : null,
    })
      .then(setEntries)
      .catch(() => toast.error(t("failed")))

  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">{t("title")}</h2>
      <ul className="space-y-3">
        {entries.map(({ origin, decisions }) => {
          const rows: BrowserSitePermissionKey[] = [
            ...BROWSER_SITE_PERMISSIONS.filter((key) => decisions[key]),
            ...Object.keys(decisions)
              .filter(isBrowserExternalAppPermission)
              .sort(),
          ]
          return (
            <li key={origin}>
              <div className="truncate text-sm">{browserSiteName(origin)}</div>
              {rows.map((permission) => {
                const app = isBrowserExternalAppPermission(permission)
                const label = app
                  ? t("openLinks", {
                      scheme: browserExternalAppPermissionScheme(permission),
                    })
                  : t(`label.${permission}`)
                return (
                  <div
                    key={permission}
                    className="flex h-8 items-center justify-between gap-3 text-xs text-muted-foreground"
                  >
                    <span className="min-w-0 truncate">{label}</span>
                    <Select
                      value={decisions[permission]}
                      onValueChange={(value) =>
                        change(origin, permission, value)
                      }
                    >
                      <SelectTrigger
                        size="sm"
                        className="shrink-0 text-xs"
                        aria-label={`${browserSiteName(origin)} ${label}`}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent align="end">
                        <SelectItem value="allow">{t("allow")}</SelectItem>
                        {!app && (
                          <SelectItem value="block">{t("block")}</SelectItem>
                        )}
                        <SelectItem value="ask">{t("ask")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )
              })}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
