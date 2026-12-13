"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  AlertTriangle,
  Cloud,
  Download,
  FolderCog,
  FolderOpen,
  Loader2,
  RefreshCw,
  Search,
  Store,
  Wrench,
} from "lucide-react"
import { useTranslations } from "next-intl"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SettingsSplit } from "@/components/settings/settings-split"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import {
  isLocalDesktop,
  openPath,
  revealItemInDir,
  saveFileDialog,
} from "@/lib/platform"
import { usePluginViewsStore } from "@/lib/plugins/plugin-views"
import {
  toolAssets,
  type PluginRepository,
  type ToolAssetDetail,
  type ToolAssetSummary,
} from "@/lib/transport/tool-assets"
import { cn } from "@/lib/utils"
import {
  programReady,
  useToolsSettingsStore,
} from "@/stores/tools-settings-store"
import { HubSharedAssetsSection } from "@/components/hub-sync/hub-shared-assets-section"
import { hubSyncStatus, subscribeHubSyncStatus } from "@/lib/transport"
import { CatalogView } from "./tools/catalog-view"
import { DirectoryConfigDialog } from "./tools/directory-dialog"
import { PluginDetailView } from "./tools/plugin-detail"
import { classifySource, PluginIcon, ToolStatusLine } from "./tools/shared"

type ToolFilter = "all" | "agents" | "extensions" | "tools" | "disabled"

function isAgentPlugin(tool: ToolAssetSummary): boolean {
  return tool.contributes.includes("agent")
}

function isExtensionPlugin(tool: ToolAssetSummary): boolean {
  return (
    !isAgentPlugin(tool) &&
    (tool.contributes.includes("view") ||
      tool.contributes.includes("editor") ||
      tool.contributes.includes("selectionAction"))
  )
}

export function ToolsSettingsPage() {
  const t = useTranslations("ToolsSettings")
  const tHub = useTranslations("HubSync")
  const [tools, setTools] = useState<ToolAssetSummary[]>([])
  const [hubConfigured, setHubConfigured] = useState(false)
  const [showHubAssets, setShowHubAssets] = useState(false)
  const [root, setRoot] = useState("")
  const [defaultRoot, setDefaultRoot] = useState("")
  const [isCustomDir, setIsCustomDir] = useState(false)
  const [repositories, setRepositories] = useState<PluginRepository[]>([])
  const selectedId = useToolsSettingsStore((state) => state.selectedToolId)
  const setSelectedId = useToolsSettingsStore((state) => state.selectTool)
  const desiredTab = useToolsSettingsStore((state) => state.desiredTab)
  const [detail, setDetail] = useState<ToolAssetDetail | null>(null)
  const [detailVersion, setDetailVersion] = useState(0)
  const [loading, setLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [updatingPackage, setUpdatingPackage] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 右侧显示插件仓库还是选中插件的详情；没装任何插件时默认进仓库。
  const [showCatalog, setShowCatalog] = useState(false)
  useEffect(() => {
    if (desiredTab) {
      setShowCatalog(false)
      setShowHubAssets(false)
    }
  }, [desiredTab])

  useEffect(() => {
    let mounted = true
    let unsub: (() => void) | null = null
    void (async () => {
      try {
        const status = await hubSyncStatus()
        if (mounted) setHubConfigured(status.configured)
        const off = await subscribeHubSyncStatus((next) => {
          if (!mounted) return
          setHubConfigured(next.configured)
          if (!next.configured) setShowHubAssets(false)
        })
        if (mounted) unsub = off
        else off()
      } catch {
        // 单机或测试环境忽略
      }
    })()
    return () => {
      mounted = false
      unsub?.()
    }
  }, [])
  const [showDirDialog, setShowDirDialog] = useState(false)
  const [removing, setRemoving] = useState<ToolAssetSummary | null>(null)

  // 左侧列表筛选
  const [searchQuery, setSearchQuery] = useState("")
  const [filter, setFilter] = useState<ToolFilter>("all")

  const syncPrograms = useCallback((nextTools: ToolAssetSummary[]) => {
    const store = useToolsSettingsStore.getState()
    for (const tool of nextTools) {
      if (!tool.contributes.includes("install")) continue
      void store.loadProgram(tool.id).then(() => {
        const { programs, updateChecks, checkUpdate } =
          useToolsSettingsStore.getState()
        if (programReady(programs[tool.id]) && !(tool.id in updateChecks)) {
          void checkUpdate(tool.id)
        }
      })
    }
  }, [])

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await toolAssets({ type: "list" })
      if (response.type !== "list") throw new Error(t("unexpectedResponse"))
      setTools(response.tools)
      setRoot(response.directory)
      if (response.defaultDirectory !== undefined) {
        setDefaultRoot(response.defaultDirectory)
      }
      setIsCustomDir(response.isCustomDirectory ?? false)
      if (response.repositories) {
        setRepositories(response.repositories)
      }
      if (response.tools.length === 0) setShowCatalog(true)
      syncPrograms(response.tools)
      const current = useToolsSettingsStore.getState().selectedToolId
      setSelectedId(
        current && response.tools.some((tool) => tool.id === current)
          ? current
          : (response.tools[0]?.id ?? null)
      )
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [setSelectedId, syncPrograms, t])

  useEffect(() => {
    void reload()
  }, [reload])

  // 重查所有已装程序的最新版本（会联网，只在用户点按钮时做）。
  const checkAllUpdates = useCallback(async () => {
    setCheckingUpdates(true)
    const store = useToolsSettingsStore.getState()
    await Promise.all(
      tools
        .filter((tool) => programReady(store.programs[tool.id]))
        .map((tool) => store.checkUpdate(tool.id))
    )
    setCheckingUpdates(false)
  }, [tools])

  const setEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      setError(null)
      try {
        const response = await toolAssets({ type: "set_enabled", id, enabled })
        if (response.type !== "list") throw new Error(t("unexpectedResponse"))
        setTools(response.tools)
        void usePluginViewsStore.getState().load()
      } catch (cause) {
        setError(toErrorMessage(cause))
      }
    },
    [t]
  )

  const updatePackage = useCallback(
    async (summary: ToolAssetSummary) => {
      setUpdatingPackage(true)
      setError(null)
      try {
        const response = await toolAssets({ type: "update", id: summary.id })
        if (response.type !== "list") throw new Error(t("unexpectedResponse"))
        setTools(response.tools)
        setDetailVersion((v) => v + 1)
        void usePluginViewsStore.getState().load()
        toast.success(t("packageUpdated", { name: summary.name }))
      } catch (cause) {
        setError(toErrorMessage(cause))
      } finally {
        setUpdatingPackage(false)
      }
    },
    [t]
  )

  const pack = useCallback(
    async (summary: ToolAssetSummary) => {
      const name = `${summary.id}${summary.version ? `-${summary.version}` : ""}.zip`
      const path = await saveFileDialog({
        title: t("packTitle"),
        defaultPath: name,
        filters: [{ name: "zip", extensions: ["zip"] }],
      })
      if (!path) return
      setError(null)
      try {
        await toolAssets({ type: "pack", id: summary.id, path })
        toast.success(t("packed", { name: summary.name }), {
          description: path,
          action: {
            label: t("revealPacked"),
            onClick: () => void revealItemInDir(path),
          },
        })
      } catch (cause) {
        setError(toErrorMessage(cause))
      }
    },
    [t]
  )

  const remove = useCallback(
    async (summary: ToolAssetSummary) => {
      setError(null)
      try {
        const response = await toolAssets({ type: "remove", id: summary.id })
        if (response.type !== "list") throw new Error(t("unexpectedResponse"))
        setTools(response.tools)
        setSelectedId(response.tools[0]?.id ?? null)
        if (response.tools.length === 0) setShowCatalog(true)
        void usePluginViewsStore.getState().load()
        toast.success(t("removed", { name: summary.name }))
      } catch (cause) {
        setError(toErrorMessage(cause))
      }
    },
    [setSelectedId, t]
  )

  const installed = useCallback(
    (next: ToolAssetSummary[]) => {
      setTools(next)
      syncPrograms(next)
      if (!selectedId) setSelectedId(next[0]?.id ?? null)
      void usePluginViewsStore.getState().load()
    },
    [selectedId, setSelectedId, syncPrograms]
  )

  const openTool = useCallback(
    (id: string) => {
      setShowCatalog(false)
      setSelectedId(id)
    },
    [setSelectedId]
  )

  const handleDirectoryUpdated = useCallback(
    (result: {
      directory: string
      defaultDirectory: string
      isCustomDirectory: boolean
      tools: ToolAssetSummary[]
    }) => {
      setRoot(result.directory)
      setDefaultRoot(result.defaultDirectory)
      setIsCustomDir(result.isCustomDirectory)
      setTools(result.tools)
      syncPrograms(result.tools)
      const current = useToolsSettingsStore.getState().selectedToolId
      const nextSelected =
        current && result.tools.some((tool) => tool.id === current)
          ? current
          : (result.tools[0]?.id ?? null)
      setSelectedId(nextSelected)
      setDetailVersion((v) => v + 1)
      if (result.tools.length === 0) setShowCatalog(true)
      void usePluginViewsStore.getState().load()
    },
    [setSelectedId, syncPrograms]
  )

  const selectedEnabled =
    tools.find((tool) => tool.id === selectedId)?.enabled ?? true

  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      return
    }
    let active = true
    setDetailLoading(true)
    setError(null)
    void toolAssets({ type: "load", id: selectedId })
      .then(
        (response) => {
          if (!active) return
          if (response.type !== "detail") {
            setError(t("unexpectedResponse"))
            return
          }
          setDetail(response.detail)
        },
        (cause) => {
          if (active) setError(toErrorMessage(cause))
        }
      )
      .finally(() => {
        if (active) setDetailLoading(false)
      })
    return () => {
      active = false
    }
  }, [detailVersion, selectedId, t])

  const counts = useMemo(
    () => ({
      all: tools.length,
      agents: tools.filter(isAgentPlugin).length,
      extensions: tools.filter(isExtensionPlugin).length,
      tools: tools.filter(
        (tool) => !isAgentPlugin(tool) && !isExtensionPlugin(tool)
      ).length,
      disabled: tools.filter((tool) => !tool.enabled).length,
    }),
    [tools]
  )

  const filteredTools = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase()
    return tools.filter((tool) => {
      if (filter === "agents" && !isAgentPlugin(tool)) return false
      if (filter === "extensions" && !isExtensionPlugin(tool)) return false
      if (
        filter === "tools" &&
        (isAgentPlugin(tool) || isExtensionPlugin(tool))
      ) {
        return false
      }
      if (filter === "disabled" && tool.enabled) return false
      if (!needle) return true
      return (
        tool.name.toLowerCase().includes(needle) ||
        tool.id.toLowerCase().includes(needle) ||
        (tool.description ?? "").toLowerCase().includes(needle) ||
        (tool.tags ?? []).some((tag) => tag.toLowerCase().includes(needle))
      )
    })
  }, [filter, searchQuery, tools])

  const groups = useMemo(
    () =>
      [
        {
          label: t("groupAgents"),
          items: filteredTools.filter(isAgentPlugin),
        },
        {
          label: t("groupExtensions"),
          items: filteredTools.filter(isExtensionPlugin),
        },
        {
          label: t("groupTools"),
          items: filteredTools.filter(
            (tool) => !isAgentPlugin(tool) && !isExtensionPlugin(tool)
          ),
        },
      ].filter((group) => group.items.length > 0),
    [filteredTools, t]
  )

  const enabledRepoCount = useMemo(
    () => repositories.filter((repo) => repo.enabled).length,
    [repositories]
  )

  const filterChips: { id: ToolFilter; label: string; count: number }[] = [
    { id: "all", label: t("filterAll"), count: counts.all },
    { id: "agents", label: t("filterAgents"), count: counts.agents },
    {
      id: "extensions",
      label: t("filterExtensions"),
      count: counts.extensions,
    },
    { id: "tools", label: t("filterTools"), count: counts.tools },
    { id: "disabled", label: t("filterDisabled"), count: counts.disabled },
  ]

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              <Wrench className="h-4 w-4" />
              {t("title")}
            </h2>
            {isCustomDir ? (
              <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                {t("customDirBadge")}
              </Badge>
            ) : null}
          </div>
          <p className="truncate text-xs text-muted-foreground" title={root}>
            {root || t("description")}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="h-8 gap-1.5 text-xs"
          title={t("changeDir")}
          onClick={() => setShowDirDialog(true)}
          disabled={loading}
        >
          <FolderCog className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">{t("changeDir")}</span>
        </Button>
        {isLocalDesktop() && (
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8"
            title={t("openDir")}
            aria-label={t("openDir")}
            onClick={() => void openPath(root)}
            disabled={!root}
          >
            <FolderOpen className="h-4 w-4" />
          </Button>
        )}
        <Button
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          title={t("checkUpdates")}
          aria-label={t("checkUpdates")}
          onClick={() => void checkAllUpdates()}
          disabled={loading || checkingUpdates}
        >
          {checkingUpdates ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Download className="h-4 w-4" />
          )}
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          title={t("refresh")}
          aria-label={t("refresh")}
          onClick={() => void reload()}
          disabled={loading}
        >
          <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
        </Button>
      </header>

      {error ? (
        <div className="flex items-center gap-2 border-b bg-destructive/5 px-4 py-2 text-xs text-destructive">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {error}
        </div>
      ) : null}

      <SettingsSplit
        list={
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="shrink-0 space-y-2 border-b p-2">
              <button
                type="button"
                onClick={() => {
                  setShowHubAssets(false)
                  setShowCatalog(true)
                }}
                className={cn(
                  "flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm font-medium hover:bg-muted",
                  showCatalog && !showHubAssets && "bg-muted"
                )}
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                  <Store className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1 truncate">{t("catalog")}</span>
                {enabledRepoCount > 1 ? (
                  <Badge
                    variant="secondary"
                    className="h-4 shrink-0 px-1.5 text-[10px]"
                  >
                    {t("repoCount", { count: enabledRepoCount })}
                  </Badge>
                ) : null}
              </button>

              {hubConfigured ? (
                <button
                  type="button"
                  onClick={() => {
                    setShowCatalog(false)
                    setShowHubAssets(true)
                  }}
                  className={cn(
                    "flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm font-medium hover:bg-muted",
                    showHubAssets && "bg-muted"
                  )}
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                    <Cloud className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {tHub("sharedAssets")}
                  </span>
                </button>
              ) : null}

              {tools.length > 1 || searchQuery || filter !== "all" ? (
                <div className="space-y-1.5 px-1">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={searchQuery}
                      onChange={(event) => setSearchQuery(event.target.value)}
                      placeholder={t("searchPlaceholder")}
                      className="h-7 pl-8 text-xs"
                    />
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {filterChips
                      .filter(
                        (chip) =>
                          chip.id === "all" ||
                          chip.count > 0 ||
                          filter === chip.id
                      )
                      .map((chip) => (
                        <button
                          key={chip.id}
                          type="button"
                          onClick={() => setFilter(chip.id)}
                          className={cn(
                            "rounded-md px-2 py-0.5 text-[11px] transition-colors",
                            filter === chip.id
                              ? "bg-secondary font-medium text-foreground"
                              : "text-muted-foreground hover:bg-muted"
                          )}
                        >
                          {chip.label} ({chip.count})
                        </button>
                      ))}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="min-h-0 flex-1 overflow-auto p-2">
              {loading && tools.length === 0 ? (
                <p className="flex items-center gap-2 p-3 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t("loading")}
                </p>
              ) : null}
              {!loading && tools.length === 0 ? (
                <p className="p-3 text-xs text-muted-foreground">
                  {t("empty")}
                </p>
              ) : null}
              {!loading && tools.length > 0 && groups.length === 0 ? (
                <p className="p-3 text-xs text-muted-foreground">
                  {t("noMatch")}
                </p>
              ) : null}
              {groups.map((group) => (
                <div key={group.label} className="mb-2">
                  <p className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    {group.label}
                  </p>
                  {group.items.map((tool) => {
                    const sourceKind = classifySource(tool.source)
                    return (
                      <button
                        key={tool.id}
                        type="button"
                        onClick={() => {
                          setShowHubAssets(false)
                          openTool(tool.id)
                        }}
                        className={cn(
                          "mb-0.5 flex w-full items-center gap-3 rounded-md px-3 py-2 text-left hover:bg-muted",
                          !showCatalog &&
                            !showHubAssets &&
                            selectedId === tool.id &&
                            "bg-muted",
                          !tool.enabled && "opacity-60"
                        )}
                      >
                        <PluginIcon id={tool.id} name={tool.name} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5 text-sm font-medium">
                            <span className="min-w-0 flex-1 truncate">
                              {tool.name}
                            </span>
                            {sourceKind === "custom" ? (
                              <Badge
                                variant="secondary"
                                className="h-4 shrink-0 px-1 text-[10px]"
                              >
                                {t("sourceCustom")}
                              </Badge>
                            ) : null}
                            {!tool.enabled ? (
                              <Badge
                                variant="outline"
                                className="shrink-0 text-[10px]"
                              >
                                {t("disabledBadge")}
                              </Badge>
                            ) : null}
                            {tool.diagnostics.length > 0 ? (
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                            ) : null}
                          </span>
                          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                            <ToolStatusLine tool={tool} />
                            {tool.version ? (
                              <span> · v{tool.version}</span>
                            ) : null}
                            {tool.diagnostics.length > 0 ? (
                              <span className="text-amber-600 dark:text-amber-500">
                                {" · "}
                                {t("issueCount", {
                                  count: tool.diagnostics.length,
                                })}
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>
          </div>
        }
      >
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          {showHubAssets && hubConfigured ? <HubSharedAssetsSection /> : null}
          {!showHubAssets && showCatalog ? (
            <CatalogView
              repositories={repositories}
              onRepositoriesChange={setRepositories}
              onInstalled={installed}
              onOpen={openTool}
            />
          ) : null}
          {!showHubAssets && !showCatalog && detailLoading ? (
            <div className="flex flex-1 items-center justify-center text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          ) : null}
          {!showHubAssets && !showCatalog && !detailLoading && detail ? (
            <PluginDetailView
              detail={detail}
              enabled={selectedEnabled}
              updatingPackage={updatingPackage}
              onSetEnabled={(checked) =>
                void setEnabled(detail.summary.id, checked)
              }
              onUpdatePackage={() => void updatePackage(detail.summary)}
              onPack={
                isLocalDesktop() ? () => void pack(detail.summary) : undefined
              }
              onRemove={() => setRemoving(detail.summary)}
            />
          ) : null}
          {!showHubAssets &&
          !showCatalog &&
          !detailLoading &&
          !detail &&
          !loading ? (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
              {t("selectTool")}
            </div>
          ) : null}
        </main>
      </SettingsSplit>

      <DirectoryConfigDialog
        open={showDirDialog}
        onOpenChange={setShowDirDialog}
        currentDirectory={root}
        defaultDirectory={defaultRoot}
        isCustomDirectory={isCustomDir}
        onUpdated={handleDirectoryUpdated}
      />

      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("removeTitle", { name: removing?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("removeBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => removing && void remove(removing)}
            >
              {t("remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default ToolsSettingsPage
