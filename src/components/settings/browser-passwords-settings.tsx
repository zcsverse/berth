"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import {
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  browserPasswordHost,
  browserPasswords,
  type BrowserPasswordEntrySummary,
  type BrowserPasswordImportResult,
  type BrowserPasswordImportSource,
  type BrowserPasswordsStatus,
} from "@/lib/desktop/browser-passwords"
import { toast } from "@/lib/notify"
import { confirmDialog } from "@/lib/platform"
import {
  BrowserPasswordEntryDialog,
  type BrowserPasswordDraft,
} from "./browser-password-entry-dialog"

type Vault = {
  status: BrowserPasswordsStatus
  entries: BrowserPasswordEntrySummary[]
  neverOrigins: string[]
  sources: BrowserPasswordImportSource[]
}

/** 一屏放得下时不需要搜索框。 */
const SEARCH_THRESHOLD = 6

/** http 的站点保留协议，免得和 https 的同名站点混淆。 */
const siteLabel = (origin: string) =>
  origin.startsWith("http:") ? origin : browserPasswordHost(origin)

const byName = (
  a: BrowserPasswordEntrySummary,
  b: BrowserPasswordEntrySummary
) =>
  browserPasswordHost(a.origin).localeCompare(browserPasswordHost(b.origin)) ||
  a.origin.localeCompare(b.origin) ||
  a.username.localeCompare(b.username)

/** 设置 → 高级 → 浏览器密码。移植自 Orca（stablyai/orca，MIT）的 BrowserPasswordsSection。 */
export function BrowserPasswordsSettings() {
  const t = useTranslations("BrowserPasswordsSettings")
  const [vault, setVault] = useState<Vault | null>(null)
  const [query, setQuery] = useState("")
  const [draft, setDraft] = useState<BrowserPasswordDraft | null>(null)
  const [busy, setBusy] = useState(false)
  const editRequest = useRef(0)

  const refresh = useCallback(async () => {
    const [status, entries, neverOrigins, sources] = await Promise.all([
      browserPasswords("status", {}),
      browserPasswords("list", {}),
      browserPasswords("listNever", {}),
      browserPasswords("importSources", {}),
    ])
    setVault({
      status,
      entries: entries.sort(byName),
      neverOrigins,
      sources,
    })
  }, [])

  /** 执行一个操作再刷新；`run` 返回 false 表示没做成。 */
  const perform = useCallback(
    async (run: () => Promise<boolean>) => {
      setBusy(true)
      try {
        if (!(await run())) toast.error(t("failed"))
        await refresh()
      } catch (error) {
        console.warn("[BrowserPasswords] command failed", error)
        toast.error(t("failed"))
      } finally {
        setBusy(false)
      }
    },
    [refresh, t]
  )

  useEffect(() => {
    void refresh().catch((error) => {
      console.warn("[BrowserPasswords] load failed", error)
      toast.error(t("failed"))
    })
  }, [refresh, t])

  if (!vault) return null
  const { status, entries, neverOrigins, sources } = vault
  const { settings, availability, reauthMethod } = status

  const runImport = (run: () => Promise<BrowserPasswordImportResult>) =>
    void perform(async () => {
      const result = await run()
      if (!result.ok) {
        if (result.reason === "failed" && result.detail)
          toast.error(t(`importErrors.${result.detail}`))
        return (
          result.reason === "canceled" ||
          (result.reason === "failed" && Boolean(result.detail))
        )
      }
      // 导入了哪些列表里看得见，只说没导入的
      const { imported, ...skipped } = result.summary
      const parts = (
        ["duplicates", "conflicts", "invalid", "undecryptable"] as const
      )
        .filter((kind) => skipped[kind] > 0)
        .map((kind) => t(`skipped.${kind}`, { count: skipped[kind] }))
      if (parts.length > 0 || imported === 0)
        toast.info(t("imported", { count: imported }), {
          description: parts.join(" · ") || undefined,
        })
      return true
    })

  const edit = async (entry: BrowserPasswordEntrySummary) => {
    const request = ++editRequest.current
    const details = await browserPasswords("entryDetails", {
      entryId: entry.id,
    }).catch(() => ({ ok: false, reason: "unavailable" }) as const)
    if (request !== editRequest.current) return
    if (!details.ok) {
      toast.error(
        details.reason === "auth-failed" ? t("authFailed") : t("failed")
      )
      return
    }
    setDraft({
      entryId: entry.id,
      site: siteLabel(entry.origin),
      username: entry.username,
      password: details.password,
      note: details.note,
    })
  }

  const copy = async (entry: BrowserPasswordEntrySummary) => {
    const result = await browserPasswords("copyPassword", {
      entryId: entry.id,
    }).catch(() => ({ ok: false, reason: "unavailable" }) as const)
    if (result.ok) toast.success(t("copied"))
    else
      toast.error(
        result.reason === "auth-failed" ? t("authFailed") : t("failed")
      )
  }

  const remove = async (entry: BrowserPasswordEntrySummary) => {
    const name = [siteLabel(entry.origin), entry.username]
      .filter(Boolean)
      .join(" · ")
    if (await confirmDialog(t("deleteConfirm", { name })))
      await perform(() =>
        browserPasswords("deleteEntry", { entryId: entry.id })
      )
  }

  const deleteAll = async () => {
    if (await confirmDialog(t("deleteAllConfirm")))
      await perform(async () => (await browserPasswords("deleteAll", {})).ok)
  }

  const needle = query.trim().toLowerCase()
  const shown = entries.filter(({ origin, username }) =>
    `${origin}\n${username}`.toLowerCase().includes(needle)
  )
  // 文件或密钥打不开时，删掉重来是唯一的出路
  const broken =
    !availability.available &&
    (availability.reason === "unreadable" ||
      availability.reason === "unsealable")

  return (
    <section className="space-y-4">
      <div className="flex items-center gap-2">
        <KeyRound className="size-4 shrink-0" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">
          {t("title")}
        </h2>
        {availability.available && (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy}
                >
                  {t("import")}
                  <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-48">
                {sources.map((source) => (
                  <DropdownMenuItem
                    key={`${source.browserFamily}/${source.profileDirectory}`}
                    onSelect={() =>
                      runImport(() =>
                        browserPasswords("importFromBrowser", {
                          browserFamily: source.browserFamily,
                          profileDirectory: source.profileDirectory,
                        })
                      )
                    }
                  >
                    {[source.browserLabel, source.profileLabel]
                      .filter(Boolean)
                      .join(" · ")}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuItem
                  onSelect={() =>
                    runImport(() => browserPasswords("importCsv", {}))
                  }
                >
                  {t("csvFile")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={() => {
                editRequest.current += 1
                setDraft({ site: "", username: "", password: "", note: "" })
              }}
            >
              <Plus />
              {t("add")}
            </Button>
          </>
        )}
      </div>

      {availability.available ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="browser-passwords-offer" className="text-xs">
              {t("offerToSave")}
            </Label>
            <Switch
              id="browser-passwords-offer"
              checked={settings.offerToSave}
              disabled={busy}
              onCheckedChange={(offerToSave) =>
                void perform(() =>
                  browserPasswords("updateSettings", { offerToSave })
                )
              }
            />
          </div>
          {reauthMethod !== "none" && (
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="browser-passwords-reauth" className="text-xs">
                {t("fillRequiresReauth")}
              </Label>
              <Switch
                id="browser-passwords-reauth"
                checked={settings.fillRequiresReauth}
                disabled={busy || reauthMethod !== "touch-id"}
                onCheckedChange={(fillRequiresReauth) =>
                  void perform(() =>
                    browserPasswords("updateSettings", { fillRequiresReauth })
                  )
                }
              />
            </div>
          )}
        </div>
      ) : (
        <p role="alert" className="text-xs text-destructive">
          {t(`unavailable.${availability.reason}`)}
        </p>
      )}

      {entries.length > SEARCH_THRESHOLD && (
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("search")}
          aria-label={t("search")}
        />
      )}

      {shown.length > 0 && (
        <ul className="-mx-2">
          {shown.map((entry) => (
            <li
              key={entry.id}
              className="group relative rounded-md px-2 py-1 hover:bg-muted focus-within:bg-muted"
            >
              <div className="truncate text-sm">{siteLabel(entry.origin)}</div>
              <div className="truncate text-xs text-muted-foreground">
                {entry.username}
              </div>
              {/* 浮在行尾：平时不占位，窄面板里网站名也能看全 */}
              <div className="absolute inset-y-0 right-1 flex items-center rounded-md bg-muted opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                {[
                  { icon: Copy, label: t("copy"), run: copy },
                  { icon: Pencil, label: t("edit"), run: edit },
                  { icon: Trash2, label: t("delete"), run: remove },
                ].map(({ icon: Icon, label, run }) => (
                  <Button
                    key={label}
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title={label}
                    aria-label={`${label} ${siteLabel(entry.origin)} ${entry.username}`}
                    disabled={busy}
                    onClick={() => void run(entry)}
                  >
                    <Icon />
                  </Button>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}

      {neverOrigins.length > 0 && (
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className="-ml-2.5">
              {t("neverSaved", { count: neverOrigins.length })}
              <ChevronRight className="transition-transform in-data-[state=open]:rotate-90" />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ul className="-mx-2">
              {neverOrigins.map((origin) => (
                <li
                  key={origin}
                  className="flex h-8 items-center gap-2 rounded-md px-2 text-sm hover:bg-muted/50"
                >
                  <span className="min-w-0 flex-1 truncate">
                    {siteLabel(origin)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title={t("remove")}
                    aria-label={`${t("remove")} ${siteLabel(origin)}`}
                    disabled={busy}
                    onClick={() =>
                      void perform(() =>
                        browserPasswords("removeNever", { origin })
                      )
                    }
                  >
                    <X />
                  </Button>
                </li>
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      )}

      {(broken || entries.length > 0 || neverOrigins.length > 0) && (
        <Button
          type="button"
          variant="destructive"
          size="xs"
          disabled={busy}
          onClick={() => void deleteAll()}
        >
          {t("deleteAll")}
        </Button>
      )}

      <BrowserPasswordEntryDialog
        initial={draft}
        onDone={(saved) => {
          setDraft(null)
          if (saved) void perform(async () => true)
        }}
      />
    </section>
  )
}
