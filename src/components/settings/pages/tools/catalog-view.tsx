"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  AlertTriangle,
  Check,
  Download,
  GitBranch,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Store,
  Trash2,
} from "lucide-react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import {
  toolAssets,
  type CatalogRepositoryStatus,
  type PluginRepository,
  type ToolAssetSummary,
  type ToolCatalogEntry,
} from "@/lib/transport/tool-assets"
import { cn } from "@/lib/utils"
import { useToolsSettingsStore } from "@/stores/tools-settings-store"
import { isNewerVersion, PluginIcon } from "./shared"

/** 插件仓库：支持官方与自定义多仓库聚合浏览、仓库增删启停，以及按 Git URL 直接安装。 */
export function CatalogView({
  tools,
  onRepositoriesChange,
  onInstalled,
  onOpen,
}: {
  tools: ToolAssetSummary[]
  onRepositoriesChange?: (repos: PluginRepository[]) => void
  onInstalled: (tools: ToolAssetSummary[]) => void
  onOpen: (id: string) => void
}) {
  const t = useTranslations("ToolsSettings")
  const [catalog, setCatalog] = useState<{
    repository: string
    repositories: CatalogRepositoryStatus[]
    plugins: ToolCatalogEntry[]
  } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [installing, setInstalling] = useState<string | null>(null)
  const [activeRepoId, setActiveRepoId] = useState<string>("all")
  const [query, setQuery] = useState("")

  // 仓库管理面板
  const [showManageRepos, setShowManageRepos] = useState(false)
  const [newRepoName, setNewRepoName] = useState("")
  const [newRepoUrl, setNewRepoUrl] = useState("")
  const [addingRepo, setAddingRepo] = useState(false)
  const [busyRepoId, setBusyRepoId] = useState<string | null>(null)

  // 直接按 Git URL 安装
  const [directUrl, setDirectUrl] = useState("")
  const [directInstalling, setDirectInstalling] = useState(false)

  const load = useCallback(
    async (repositoryId?: string) => {
      setLoading(true)
      setError(null)
      try {
        const response = await toolAssets(
          repositoryId ? { type: "catalog", repositoryId } : { type: "catalog" }
        )
        if (response.type !== "catalog") {
          throw new Error(t("unexpectedResponse"))
        }
        const repos: CatalogRepositoryStatus[] = response.repositories ?? [
          {
            id: "official",
            name: "Berth Official",
            url: response.repository,
            enabled: true,
            builtin: true,
            pluginCount: response.plugins.length,
            error: null,
          },
        ]
        setCatalog({
          repository: response.repository,
          repositories: repos,
          plugins: response.plugins,
        })
        // 只看一个仓库时没有其余仓库的版本，不拿它当全部
        if (!repositoryId) {
          useToolsSettingsStore.getState().setLatestPlugins(response.plugins)
        }
        onRepositoriesChange?.(
          repos.map(({ id, name, url, enabled, builtin }) => ({
            id,
            name,
            url,
            enabled,
            builtin,
          }))
        )
      } catch (cause) {
        setError(toErrorMessage(cause))
      } finally {
        setLoading(false)
      }
    },
    [onRepositoriesChange, t]
  )

  useEffect(() => {
    void load()
  }, [load])

  const install = useCallback(
    async (entry: ToolCatalogEntry) => {
      const updating = entry.installed
      const key = `${entry.repositoryId ?? "default"}:${entry.id}`
      setInstalling(key)
      setError(null)
      try {
        const response = await toolAssets(
          updating
            ? { type: "update", id: entry.id }
            : { type: "install", source: entry.source }
        )
        if (response.type !== "list") throw new Error(t("unexpectedResponse"))
        onInstalled(response.tools)
        setCatalog(
          (current) =>
            current && {
              ...current,
              plugins: current.plugins.map((item) =>
                item.id === entry.id
                  ? {
                      ...item,
                      installed: true,
                      installedVersion: item.version,
                      installedSource: updating
                        ? item.installedSource
                        : entry.source,
                    }
                  : item
              ),
            }
        )
        toast.success(
          t(updating ? "catalogUpdated" : "catalogInstalled", {
            name: entry.name,
          })
        )
      } catch (cause) {
        setError(toErrorMessage(cause))
      } finally {
        setInstalling(null)
      }
    },
    [onInstalled, t]
  )

  const handleAddRepository = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!newRepoUrl.trim()) return
    setAddingRepo(true)
    setError(null)
    try {
      const response = await toolAssets({
        type: "add_repository",
        name: newRepoName.trim(),
        url: newRepoUrl.trim(),
      })
      if (response.type !== "repositories") {
        throw new Error(t("unexpectedResponse"))
      }
      const added = response.repositories[response.repositories.length - 1]
      onRepositoriesChange?.(response.repositories)
      setNewRepoName("")
      setNewRepoUrl("")
      toast.success(t("repoAdded", { name: added?.name ?? newRepoUrl.trim() }))
      await load()
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setAddingRepo(false)
    }
  }

  const handleToggleRepository = async (
    repo: CatalogRepositoryStatus,
    enabled: boolean
  ) => {
    setBusyRepoId(repo.id)
    setError(null)
    try {
      const response = await toolAssets({
        type: "update_repository",
        id: repo.id,
        enabled,
      })
      if (response.type !== "repositories") {
        throw new Error(t("unexpectedResponse"))
      }
      onRepositoriesChange?.(response.repositories)
      await load()
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setBusyRepoId(null)
    }
  }

  const handleRemoveRepository = async (repo: CatalogRepositoryStatus) => {
    setBusyRepoId(repo.id)
    setError(null)
    try {
      const response = await toolAssets({
        type: "remove_repository",
        id: repo.id,
      })
      if (response.type !== "repositories") {
        throw new Error(t("unexpectedResponse"))
      }
      onRepositoriesChange?.(response.repositories)
      if (activeRepoId === repo.id) setActiveRepoId("all")
      toast.success(t("repoRemoved", { name: repo.name }))
      await load()
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setBusyRepoId(null)
    }
  }

  const handleDirectInstall = async (event: React.FormEvent) => {
    event.preventDefault()
    const source = directUrl.trim()
    if (!source) return
    setDirectInstalling(true)
    setError(null)
    try {
      const response = await toolAssets({ type: "install", source })
      if (response.type !== "list") throw new Error(t("unexpectedResponse"))
      onInstalled(response.tools)
      setDirectUrl("")
      toast.success(t("catalogInstalled", { name: source }))
      await load()
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setDirectInstalling(false)
    }
  }

  const fromSource = useMemo(
    () => new Set(tools.filter((tool) => tool.fromSource).map(({ id }) => id)),
    [tools]
  )
  const repos = useMemo(() => catalog?.repositories ?? [], [catalog])
  const enabledRepos = useMemo(
    () => repos.filter((repo) => repo.enabled),
    [repos]
  )
  const repoErrors = useMemo(
    () => repos.filter((repo) => repo.enabled && repo.error),
    [repos]
  )

  const visiblePlugins = useMemo(() => {
    const items = catalog?.plugins ?? []
    const needle = query.trim().toLowerCase()
    return items.filter((entry) => {
      if (activeRepoId !== "all" && entry.repositoryId !== activeRepoId) {
        return false
      }
      if (!needle) return true
      return (
        entry.name.toLowerCase().includes(needle) ||
        entry.id.toLowerCase().includes(needle) ||
        (entry.description ?? "").toLowerCase().includes(needle) ||
        (entry.repositoryName ?? "").toLowerCase().includes(needle)
      )
    })
  }, [activeRepoId, catalog, query])

  return (
    <>
      <div className="flex shrink-0 items-start gap-3 border-b px-4 py-4">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
          <Store className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold">{t("catalog")}</h3>
            {repos.length > 0 ? (
              <Badge variant="secondary" className="text-[11px]">
                {t("repoCount", { count: enabledRepos.length })}
              </Badge>
            ) : null}
          </div>
          {catalog && repos.length <= 1 ? (
            <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
              {catalog.repository}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant={showManageRepos ? "secondary" : "outline"}
            className="h-8 text-xs"
            onClick={() => setShowManageRepos((prev) => !prev)}
          >
            <Settings2 className="mr-1.5 h-3.5 w-3.5" />
            {t("manageRepos")}
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8"
            title={t("refresh")}
            aria-label={t("refresh")}
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-4">
        {showManageRepos ? (
          <div className="mb-4 space-y-3 rounded-lg border bg-muted/20 p-4">
            <div className="space-y-2">
              <p className="text-xs font-semibold">{t("manageRepos")}</p>
              <ul className="divide-y rounded-md border bg-background">
                {repos.map((repo) => (
                  <li
                    key={repo.id}
                    className="flex items-center gap-3 px-3 py-2 text-xs"
                  >
                    <GitBranch className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium">
                          {repo.name}
                        </span>
                        {repo.builtin ? (
                          <Badge
                            variant="outline"
                            className="h-4 px-1.5 text-[10px]"
                          >
                            {t("repoBuiltinBadge")}
                          </Badge>
                        ) : null}
                        {repo.enabled && !repo.error ? (
                          <span className="text-[11px] text-muted-foreground">
                            ({repo.pluginCount})
                          </span>
                        ) : null}
                      </div>
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        {repo.url}
                      </p>
                      {repo.error ? (
                        <p className="mt-0.5 break-all text-[11px] text-destructive">
                          {repo.error}
                        </p>
                      ) : null}
                    </div>
                    <Switch
                      checked={repo.enabled}
                      disabled={busyRepoId === repo.id}
                      onCheckedChange={(checked) =>
                        void handleToggleRepository(repo, checked)
                      }
                    />
                    {!repo.builtin ? (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7 text-muted-foreground hover:text-destructive"
                        title={t("repoDelete")}
                        aria-label={t("repoDelete")}
                        disabled={busyRepoId === repo.id}
                        onClick={() => void handleRemoveRepository(repo)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>

            <form
              onSubmit={(event) => void handleAddRepository(event)}
              className="space-y-2"
            >
              <p className="text-xs font-medium">{t("repoAddTitle")}</p>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  value={newRepoName}
                  onChange={(event) => setNewRepoName(event.target.value)}
                  placeholder={t("repoNamePlaceholder")}
                  className="h-8 text-xs sm:w-44"
                  disabled={addingRepo}
                />
                <Input
                  value={newRepoUrl}
                  onChange={(event) => setNewRepoUrl(event.target.value)}
                  placeholder={t("repoUrlPlaceholder")}
                  className="h-8 flex-1 font-mono text-xs"
                  disabled={addingRepo}
                />
                <Button
                  type="submit"
                  size="sm"
                  className="h-8 shrink-0 text-xs"
                  disabled={addingRepo || !newRepoUrl.trim()}
                >
                  {addingRepo ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  {addingRepo ? t("repoAdding") : t("repoAdd")}
                </Button>
              </div>
            </form>

            <form
              onSubmit={(event) => void handleDirectInstall(event)}
              className="space-y-2 border-t pt-3"
            >
              <p className="flex items-center gap-1.5 text-xs font-medium">
                <Link2 className="h-3.5 w-3.5 text-muted-foreground" />
                {t("repoDirectInstallTitle")}
              </p>
              <div className="flex gap-2">
                <Input
                  value={directUrl}
                  onChange={(event) => setDirectUrl(event.target.value)}
                  placeholder={t("repoDirectInstallPlaceholder")}
                  className="h-8 flex-1 font-mono text-xs"
                  disabled={directInstalling}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  className="h-8 shrink-0 text-xs"
                  disabled={directInstalling || !directUrl.trim()}
                >
                  {directInstalling ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  {t("repoDirectInstallAction")}
                </Button>
              </div>
            </form>
          </div>
        ) : null}

        {error ? (
          <div className="mb-3 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="break-all">{error}</span>
          </div>
        ) : null}

        {repoErrors.map((repo) => (
          <div
            key={repo.id}
            className="mb-3 flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-700 dark:text-amber-400"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="break-all">
              <strong>{repo.name}:</strong> {repo.error}
            </span>
          </div>
        ))}

        {catalog && (enabledRepos.length > 1 || catalog.plugins.length > 0) ? (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {enabledRepos.length > 1 ? (
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  size="sm"
                  variant={activeRepoId === "all" ? "secondary" : "ghost"}
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setActiveRepoId("all")}
                >
                  {t("repoAll")} ({catalog.plugins.length})
                </Button>
                {enabledRepos.map((repo) => (
                  <Button
                    key={repo.id}
                    size="sm"
                    variant={activeRepoId === repo.id ? "secondary" : "ghost"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setActiveRepoId(repo.id)}
                  >
                    {repo.name} ({repo.pluginCount})
                  </Button>
                ))}
              </div>
            ) : null}
            <div className="relative ml-auto min-w-[180px] flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("repoSearchPlaceholder")}
                className="h-7 pl-8 text-xs"
              />
            </div>
          </div>
        ) : null}

        {loading && !catalog ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("catalogLoading")}
          </p>
        ) : null}

        {!loading && catalog && visiblePlugins.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted-foreground">
            {t("repoEmpty")}
          </p>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          {visiblePlugins.map((entry) => {
            const installKey = `${entry.repositoryId ?? "default"}:${entry.id}`
            const sourceMismatch =
              entry.installed &&
              entry.installedSource &&
              entry.installedSource !== entry.source
            return (
              <section
                key={installKey}
                className="flex flex-col rounded-lg border p-4 transition-colors hover:border-foreground/20"
              >
                <div className="flex items-start gap-3">
                  <PluginIcon
                    id={entry.id}
                    name={entry.name}
                    src={entry.icon ?? null}
                    large
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className="truncate text-sm font-semibold">
                        {entry.name}
                      </p>
                      {entry.repositoryName && enabledRepos.length > 1 ? (
                        <Badge
                          variant="outline"
                          className="h-4 shrink-0 px-1.5 text-[10px]"
                        >
                          {entry.repositoryName}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {entry.id}
                      {entry.version ? ` · v${entry.version}` : ""}
                    </p>
                  </div>
                </div>
                <p className="mt-3 line-clamp-2 flex-1 text-xs text-muted-foreground">
                  {entry.description ?? ""}
                </p>
                {sourceMismatch ? (
                  <p className="mt-2 text-[11px] text-amber-600 dark:text-amber-500">
                    {t("repoSourceDiffHint")}
                  </p>
                ) : null}
                <div className="mt-3 flex justify-end">
                  {entry.installed &&
                  !sourceMismatch &&
                  !fromSource.has(entry.id) &&
                  isNewerVersion(entry.version, entry.installedVersion) ? (
                    <Button
                      size="sm"
                      className="h-7"
                      disabled={installing !== null}
                      title={
                        entry.installedVersion
                          ? `v${entry.installedVersion} → v${entry.version ?? "?"}`
                          : undefined
                      }
                      onClick={() => void install(entry)}
                    >
                      {installing === installKey ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      {installing === installKey
                        ? t("programUpdating")
                        : t("programUpdate")}
                    </Button>
                  ) : entry.installed ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7"
                      onClick={() => onOpen(entry.id)}
                    >
                      <Check className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                      {t("catalogAlreadyInstalled")}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      className="h-7"
                      disabled={installing !== null}
                      onClick={() => void install(entry)}
                    >
                      {installing === installKey ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Download className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      {installing === installKey
                        ? t("programInstalling")
                        : t("programInstall")}
                    </Button>
                  )}
                </div>
              </section>
            )
          })}
        </div>
      </div>
    </>
  )
}
