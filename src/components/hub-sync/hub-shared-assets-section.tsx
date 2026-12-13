"use client"

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  CloudDownload,
  CloudUpload,
  FileText,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  UserCog,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useSharedHubAssets } from "@/lib/hub-assets"
import type { HubAssetKind } from "@/lib/transport"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"

const ASSET_TABS: {
  id: HubAssetKind
  icon: typeof UserCog
  labelKey: "assetsExperts" | "assetsPrompts" | "assetsSkills"
}[] = [
  { id: "expert", icon: UserCog, labelKey: "assetsExperts" },
  { id: "prompt", icon: FileText, labelKey: "assetsPrompts" },
  { id: "skill", icon: Sparkles, labelKey: "assetsSkills" },
]

/**
 * Hub 共享轻资产管理面板（专家 / 提示词 / Skills），并入「设置 → 工具」页：
 * - 上方展示 Hub 已共享目录（支持一键应用到本机 / 删除）；
 * - 下方展示本机资产目录（支持搜索过滤与一键发布到 Hub，发布/应用专家可附带关联轻量 Skills）。
 */
export function HubSharedAssetsSection() {
  const t = useTranslations("HubSync")
  const {
    status,
    canWrite,
    loading,
    sharedExperts,
    sharedPrompts,
    sharedSkills,
    localAssets,
    publishAsset,
    applyAsset,
    deleteSharedAsset,
    refresh,
  } = useSharedHubAssets()

  const [tab, setTab] = useState<HubAssetKind>("expert")
  const [query, setQuery] = useState("")
  const [includeSkills, setIncludeSkills] = useState(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const q = query.trim().toLowerCase()

  const filteredLocalExperts = useMemo(
    () =>
      localAssets.experts.filter(
        (item) =>
          !q ||
          item.id.toLowerCase().includes(q) ||
          item.name.toLowerCase().includes(q)
      ),
    [localAssets.experts, q]
  )
  const filteredLocalPrompts = useMemo(
    () =>
      localAssets.prompts.filter(
        (item) => !q || item.id.toLowerCase().includes(q)
      ),
    [localAssets.prompts, q]
  )
  const filteredLocalSkills = useMemo(
    () =>
      localAssets.skills.filter(
        (item) =>
          !q ||
          item.id.toLowerCase().includes(q) ||
          (item.description?.toLowerCase().includes(q) ?? false)
      ),
    [localAssets.skills, q]
  )

  const sharedItems = useMemo(() => {
    if (tab === "expert") {
      return sharedExperts
        .filter(
          (h) =>
            !q ||
            h.id.toLowerCase().includes(q) ||
            (h.meta.name?.toLowerCase().includes(q) ?? false)
        )
        .map((h) => ({
          id: h.id,
          revision: h.revision,
          title: h.meta.name || h.id,
          subtitle: [
            h.meta.prompt ? `prompt: ${h.meta.prompt}` : null,
            h.meta.skills?.length ? `${h.meta.skills.length} skills` : null,
          ]
            .filter(Boolean)
            .join(" · "),
        }))
    }
    if (tab === "prompt") {
      return sharedPrompts
        .filter((h) => !q || h.id.toLowerCase().includes(q))
        .map((h) => ({
          id: h.id,
          revision: h.revision,
          title: h.id,
          subtitle:
            typeof h.meta.sizeBytes === "number"
              ? `${Math.max(1, Math.round(h.meta.sizeBytes / 1024))} KB`
              : "",
        }))
    }
    return sharedSkills
      .filter(
        (h) =>
          !q ||
          h.id.toLowerCase().includes(q) ||
          (h.meta.description?.toLowerCase().includes(q) ?? false)
      )
      .map((h) => ({
        id: h.id,
        revision: h.revision,
        title: h.id,
        subtitle:
          h.meta.description ||
          (typeof h.meta.fileCount === "number"
            ? `${h.meta.fileCount} files`
            : ""),
      }))
  }, [q, sharedExperts, sharedPrompts, sharedSkills, tab])

  const localItems = useMemo(() => {
    if (tab === "expert") {
      return filteredLocalExperts.map((item) => ({
        id: item.id,
        title: item.name || item.id,
        subtitle: [
          item.prompt ? `prompt: ${item.prompt}` : null,
          item.skills.length ? `${item.skills.length} skills` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      }))
    }
    if (tab === "prompt") {
      return filteredLocalPrompts.map((item) => ({
        id: item.id,
        title: item.id,
        subtitle: `${Math.max(1, Math.round(item.sizeBytes / 1024))} KB`,
      }))
    }
    return filteredLocalSkills.map((item) => ({
      id: item.id,
      title: item.id,
      subtitle: item.description || `${item.fileCount} files`,
    }))
  }, [filteredLocalExperts, filteredLocalPrompts, filteredLocalSkills, tab])

  const sharedRevById = useMemo(
    () => new Map(sharedItems.map((item) => [item.id, item.revision])),
    [sharedItems]
  )

  const handlePublish = async (id: string) => {
    const key = `publish:${tab}:${id}`
    setBusyKey(key)
    setError(null)
    try {
      const res = await publishAsset({
        assetKind: tab,
        id,
        includeSkills: tab === "expert" ? includeSkills : false,
      })
      if (res.writeResult.status === "conflict") {
        setError(t("conflict", { rev: res.writeResult.conflict.current_rev }))
      } else if (res.bundledSkillsSkipped.length > 0) {
        toast(
          t("assetPublishedPartial", {
            count: res.bundledSkillsSkipped.length,
          })
        )
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleApply = async (id: string) => {
    const key = `apply:${tab}:${id}`
    setBusyKey(key)
    setError(null)
    try {
      await applyAsset({
        assetKind: tab,
        id,
        includeSkills: tab === "expert" ? includeSkills : false,
      })
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleDelete = async (id: string, rev: number) => {
    const key = `delete:${tab}:${id}`
    setBusyKey(key)
    setError(null)
    try {
      const res = await deleteSharedAsset(tab, id, rev)
      if (res.status === "conflict") {
        setError(t("conflict", { rev: res.conflict.current_rev }))
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  const tabCounts: Record<HubAssetKind, number> = {
    expert: sharedExperts.length,
    prompt: sharedPrompts.length,
    skill: sharedSkills.length,
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-5 py-3">
        <div className="flex items-center gap-1">
          {ASSET_TABS.map(({ id, icon: Icon, labelKey }) => {
            const active = tab === id
            return (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                )}
              >
                <Icon className="size-3.5" />
                <span>{t(labelKey)}</span>
                {tabCounts[id] > 0 ? (
                  <span className="rounded bg-background/70 px-1 text-[0.625rem] tabular-nums">
                    {tabCounts[id]}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>

        <div className="flex items-center gap-2">
          {tab === "expert" ? (
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={includeSkills}
                onChange={(e) => setIncludeSkills(e.target.checked)}
                className="size-3.5 rounded border-input"
              />
              <span>{t("includeExpertSkills")}</span>
            </label>
          ) : null}
          <div className="relative w-44">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("searchPlaceholder")}
              className="h-7 pl-7 text-xs"
            />
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            onClick={() => void refresh()}
            disabled={loading}
            title={t("refresh")}
            aria-label={t("refresh")}
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {(!canWrite || error) && (
        <div className="shrink-0 space-y-1 border-b border-border/60 px-5 py-2 text-xs">
          {!canWrite ? (
            <div className="text-muted-foreground">
              {status?.online ? t("readonly") : t("offline")}
            </div>
          ) : null}
          {error ? <div className="text-destructive">{error}</div> : null}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
        {sharedItems.length > 0 ? (
          <section className="space-y-1">
            <h3 className="px-2 text-xs font-medium text-muted-foreground">
              {t("hubSource")} ({sharedItems.length})
            </h3>
            <div className="divide-y divide-border/40 rounded-md border border-border/60">
              {sharedItems.map((item) => {
                const applying = busyKey === `apply:${tab}:${item.id}`
                const deleting = busyKey === `delete:${tab}:${item.id}`
                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-3 px-3 py-2 text-xs hover:bg-muted/30"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-foreground">
                          {item.title}
                        </span>
                        <span className="font-mono text-[0.6875rem] text-muted-foreground">
                          v{item.revision}
                        </span>
                      </div>
                      {item.subtitle ? (
                        <div className="truncate text-[0.6875rem] text-muted-foreground">
                          {item.subtitle}
                        </div>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1 px-2 text-xs"
                      disabled={busyKey !== null}
                      onClick={() => void handleApply(item.id)}
                    >
                      <CloudDownload className="size-3.5" />
                      {applying ? "..." : t("applyToLocal")}
                    </Button>
                    {canWrite ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7 text-muted-foreground hover:text-destructive"
                        disabled={busyKey !== null}
                        onClick={() =>
                          void handleDelete(item.id, item.revision)
                        }
                        title={t("delete")}
                        aria-label={t("delete")}
                      >
                        <Trash2
                          className={cn(
                            "size-3.5",
                            deleting && "animate-pulse"
                          )}
                        />
                      </Button>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </section>
        ) : null}

        {localItems.length > 0 ? (
          <section className="space-y-1">
            <h3 className="px-2 text-xs font-medium text-muted-foreground">
              {t("localSource")} ({localItems.length})
            </h3>
            <div className="divide-y divide-border/40 rounded-md border border-border/60">
              {localItems.map((item) => {
                const publishing = busyKey === `publish:${tab}:${item.id}`
                const remoteRev = sharedRevById.get(item.id)
                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-3 px-3 py-2 text-xs hover:bg-muted/30"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-foreground">
                          {item.title}
                        </span>
                        {remoteRev !== undefined ? (
                          <span className="rounded bg-muted px-1.5 py-0.2 font-mono text-[0.625rem] text-muted-foreground">
                            Hub v{remoteRev}
                          </span>
                        ) : null}
                      </div>
                      {item.subtitle ? (
                        <div className="truncate text-[0.6875rem] text-muted-foreground">
                          {item.subtitle}
                        </div>
                      ) : null}
                    </div>
                    {canWrite ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs"
                        disabled={busyKey !== null}
                        onClick={() => void handlePublish(item.id)}
                      >
                        <CloudUpload className="size-3.5" />
                        {publishing ? "..." : t("publish")}
                      </Button>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  )
}
