"use client"

import { useEffect, useState } from "react"
import {
  AlertTriangle,
  Check,
  ChevronRight,
  CloudOff,
  ExternalLink,
  FileJson,
  FolderOpen,
  GitBranch,
  Loader2,
  Package,
  RefreshCw,
  Rocket,
  Shield,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
} from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { MessageResponse } from "@/components/ai-elements/message"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useOpenWorkbenchPanel } from "@/hooks/workspace/use-open-workbench-panel"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { openPath, openUrl } from "@/lib/platform"
import type { ToolAccess, ToolAssetDetail } from "@/lib/transport/tool-assets"
import type { SettingsPageId } from "@/lib/workspace/settings-tab"
import { useStatusBarLaunchStore } from "@/stores/agent-launch-store"
import { useToolsSettingsStore } from "@/stores/tools-settings-store"
import {
  hasPluginConfig,
  PluginConfigTab,
  PluginStorageCard,
} from "./plugin-config-tab"
import {
  Card,
  classifySource,
  InstallStatus,
  PluginIcon,
  resolveLocalized,
  usePluginUpdate,
} from "./shared"

const POINT_LABEL_KEYS = {
  "agent.sessions": "agentSessions",
  "agent.usage": "agentUsage",
  "agent.providerInjection": "agentProviderInjection",
  "agent.logins": "agentLogins",
  "agent.capabilityStores": "agentCapabilityStores",
  "agent.promptInput": "agentPromptInput",
  "agent.interruptKey": "agentInterruptKey",
  "agent.acp": "agentAcp",
  view: "view",
  editor: "editor",
  selectionAction: "selectionAction",
  guide: "guide",
} as const

const AGENT_FEATURES = [
  "agent.sessions",
  "agent.usage",
  "agent.providerInjection",
  "agent.logins",
  "agent.capabilityStores",
  "agent.promptInput",
  "agent.interruptKey",
  "agent.acp",
] as const

// 配置有自己的页签，不在这里列
const EXTENSION_POINTS = ["view", "editor", "selectionAction", "guide"] as const

const PERMISSION_LABEL_KEYS = {
  process: "process",
  fs: "fs",
  "project.files": "projectFiles",
  tasks: "tasks",
  agent: "agent",
  network: "network",
} as const

type PointLink = {
  labelKey: "goModelProviders"
  page: SettingsPageId
}

const POINT_LINKS: Partial<Record<keyof typeof POINT_LABEL_KEYS, PointLink>> = {
  "agent.providerInjection": {
    labelKey: "goModelProviders",
    page: "model-providers",
  },
  "agent.logins": { labelKey: "goModelProviders", page: "model-providers" },
}

type PackageAction = "update" | "publish" | "rollback"

export function PluginDetailView({
  detail,
  enabled,
  access,
  busy,
  onSetEnabled,
  onAction,
  onPack,
  onRemove,
}: {
  detail: ToolAssetDetail
  enabled: boolean
  access: ToolAccess
  /** 正在进行的整包操作；进行中其他的不能点。 */
  busy: PackageAction | null
  onSetEnabled: (enabled: boolean) => void
  onAction: (action: PackageAction) => void
  /** 打包到本机文件：没有（远程浏览器里选不了宿主上的保存位置）就不显示。 */
  onPack?: () => void
  onRemove: () => void
}) {
  const t = useTranslations("ToolsSettings")
  const tSync = useTranslations("HubSyncMark")
  const locale = useLocale()
  const [activeTab, setActiveTab] = useState("overview")
  const desiredTab = useToolsSettingsStore((state) => state.desiredTab)
  useEffect(() => {
    if (!desiredTab) return
    const next = useToolsSettingsStore.getState().consumeDesiredTab()
    if (!next) return
    queueMicrotask(() => setActiveTab(next))
  }, [desiredTab, detail.summary.id])
  const openLaunchShelf = useStatusBarLaunchStore(
    (state) => state.openLaunchShelf
  )
  const { openSettings } = useOpenWorkbenchPanel()
  const { openFilePreview } = useWorkspaceRuntimeActions()

  const {
    id,
    name,
    version,
    description,
    contributes,
    diagnostics,
    enginesBerth,
    permissions = [],
    homepage,
    source,
    rev,
    hub,
    fromSource,
  } = detail.summary
  // 归 Hub 管的只有管理设备能改；本机没有这个插件时，下面只剩 Hub 上的信息。
  const editable = !hub?.managed || access.manage
  const onDevice = detail.directory !== ""
  const isAgent = contributes.includes("agent")
  const views = detail.views ?? []
  const editors = detail.editors ?? []
  const skills = detail.skills ?? []
  const update = usePluginUpdate(detail.summary, access)
  const editorExts = editors.flatMap((editor) => editor.suffixes).join(" / ")
  const hasConfig = onDevice && hasPluginConfig(detail)
  // 换插件时停在同一个页签；新的那个没有这一页就回到概览
  const tabs = [
    "overview",
    hasConfig && "config",
    detail.usage && "agent",
    "develop",
  ]
  const shownTab = tabs.includes(activeTab) ? activeTab : "overview"

  const pointLabel = (point: keyof typeof POINT_LABEL_KEYS) => {
    if (point === "view") {
      return t("points.view", { count: views.length || 1 })
    }
    if (point === "editor") {
      return t("points.editor", { exts: editorExts || "*" })
    }
    return t(`points.${POINT_LABEL_KEYS[point]}`)
  }

  const viewNames = views
    .map((view) => {
      const place = t(view.location === "sidebar" ? "viewSidebar" : "viewTab")
      return `${resolveLocalized(view.title, locale) || view.id} (${place})`
    })
    .join(" · ")
  const points = [...AGENT_FEATURES, ...EXTENSION_POINTS].filter((point) =>
    contributes.includes(point)
  )
  const empty =
    onDevice &&
    !isAgent &&
    !hasConfig &&
    !contributes.includes("install") &&
    points.length === 0 &&
    views.length === 0 &&
    editors.length === 0 &&
    skills.length === 0

  const sourceKind = classifySource(source)
  // 版本一致、也没有可做的操作时，标题下的「组网共用」已经说清楚了
  const showHub =
    !!detail.publishable ||
    !!detail.summary.notSynced ||
    (!!hub &&
      (!!hub.requires ||
        (hub.canRollback && access.manage) ||
        hub.version !== version))

  return (
    <>
      <div className="shrink-0 space-y-2 border-b px-4 py-4">
        <div className="flex items-center gap-3">
          <PluginIcon id={id} name={name} large />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-base font-semibold" title={name}>
              {name}
            </h3>
            <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
              {version ? <span>v{version}</span> : null}
              {fromSource || source ? (
                <span>
                  {fromSource
                    ? t("sourceRepo")
                    : t(
                        sourceKind === "official"
                          ? "sourceOfficial"
                          : "sourceCustom"
                      )}
                </span>
              ) : null}
              {hub?.managed ? <span>{t("sharedBadge")}</span> : null}
              {homepage ? (
                <button
                  type="button"
                  onClick={() => void openUrl(homepage)}
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {t("homepage")}
                  <ExternalLink className="h-3 w-3" />
                </button>
              ) : null}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {update ? (
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                disabled={busy !== null}
                onClick={() => onAction("update")}
              >
                {busy === "update" ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                )}
                {busy === "update"
                  ? t("updatingPackage")
                  : update === "unknown"
                    ? t("updatePackage")
                    : t("updateTo", { version: update.version })}
              </Button>
            ) : null}
            {isAgent ? (
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                disabled={!enabled}
                onClick={() => openLaunchShelf(id)}
              >
                <Rocket className="mr-1.5 h-3.5 w-3.5" />
                {t("launchTitle")}
              </Button>
            ) : null}
            <Switch
              aria-label={t("enabled")}
              title={t("enabled")}
              checked={enabled}
              disabled={!editable || busy !== null}
              onCheckedChange={onSetEnabled}
            />
          </div>
        </div>
        {description ? (
          <p className="text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>

      <Tabs
        key={id}
        value={shownTab}
        onValueChange={setActiveTab}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <div className="shrink-0 border-b px-2">
          <TabsList variant="line" className="h-10">
            <TabsTrigger value="overview" className="px-3 text-xs">
              {t("tabOverview")}
            </TabsTrigger>
            {hasConfig ? (
              <TabsTrigger value="config" className="px-3 text-xs">
                {t("tabConfig")}
              </TabsTrigger>
            ) : null}
            {detail.usage ? (
              <TabsTrigger value="agent" className="px-3 text-xs">
                {t("tabAgent")}
              </TabsTrigger>
            ) : null}
            <TabsTrigger value="develop" className="px-3 text-xs">
              {t("tabDevelop")}
              {diagnostics.length > 0 ? (
                <AlertTriangle className="ml-1 h-3 w-3 text-amber-500" />
              ) : null}
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent
          value="overview"
          className="min-h-0 flex-1 space-y-3 overflow-auto p-4"
        >
          {onDevice && contributes.includes("install") ? (
            <InstallStatus key={id} toolId={id} />
          ) : null}

          {points.length > 0 ? (
            <Card title={t("capabilitiesTitle")}>
              <ul className="divide-y">
                {points.map((point) => {
                  const link = POINT_LINKS[point]
                  return (
                    <li
                      key={point}
                      className="flex items-center gap-2 py-2 first:pt-0 last:pb-0"
                    >
                      <Check className="h-4 w-4 shrink-0 text-emerald-600" />
                      <span className="min-w-0 flex-1">
                        {pointLabel(point)}
                        {point === "view" && viewNames ? (
                          <span className="block text-xs text-muted-foreground">
                            {viewNames}
                          </span>
                        ) : null}
                      </span>
                      {link ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 shrink-0 text-xs"
                          onClick={() => openSettings(link.page)}
                        >
                          {t(link.labelKey)}
                          <ChevronRight className="ml-0.5 h-3.5 w-3.5" />
                        </Button>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </Card>
          ) : null}

          {skills.length > 0 ? (
            <Card title={t("skillsTitle")}>
              <ul className="divide-y">
                {skills.map((skill) => (
                  <li key={skill.name} className="py-2 first:pt-0 last:pb-0">
                    <p className="flex items-center gap-1.5 font-mono text-xs font-medium">
                      <Sparkles className="h-3.5 w-3.5 text-muted-foreground" />
                      {skill.name}
                    </p>
                    {skill.description ? (
                      <p
                        className="mt-0.5 line-clamp-2 pl-5 text-xs text-muted-foreground"
                        title={skill.description}
                      >
                        {skill.description}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}

          {permissions.length > 0 ? (
            <Card title={t("permissions.title")}>
              <ul className="divide-y">
                {permissions.map((perm) => (
                  <li
                    key={perm}
                    className="flex items-center gap-2 py-1.5 text-xs first:pt-0 last:pb-0"
                  >
                    <Shield className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1" title={perm}>
                      {perm in PERMISSION_LABEL_KEYS
                        ? t(
                            `permissions.${PERMISSION_LABEL_KEYS[perm as keyof typeof PERMISSION_LABEL_KEYS]}`
                          )
                        : perm}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}

          {showHub ? (
            <Card
              title={t("hubTitle")}
              action={
                <div className="flex flex-wrap justify-end gap-2">
                  {hub?.canRollback && access.manage ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => onAction("rollback")}
                    >
                      {busy === "rollback" ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Undo2 className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      {t("hubRollback")}
                    </Button>
                  ) : null}
                  {detail.publishable ? (
                    <Button
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => onAction("publish")}
                    >
                      {busy === "publish" ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Upload className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      {t("hubPublish")}
                    </Button>
                  ) : null}
                </div>
              }
            >
              <p className="text-xs text-muted-foreground">
                {hub
                  ? t("hubVersion", { version: hub.version ?? "-" })
                  : t("hubMissing")}
              </p>
              {detail.summary.notSynced ? (
                <p className="mt-1 flex items-center gap-1.5 text-amber-600 dark:text-amber-500">
                  <CloudOff className="h-3.5 w-3.5 shrink-0" />
                  {tSync("notSynced", { reason: detail.summary.notSynced })}
                </p>
              ) : null}
              {hub?.requires ? (
                <p className="mt-1 flex items-center gap-1.5 text-amber-600 dark:text-amber-500">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {t("hubRequires", { range: hub.requires })}
                </p>
              ) : null}
            </Card>
          ) : null}

          {empty ? (
            <p className="text-sm text-muted-foreground">
              {t("providesNothing")}
            </p>
          ) : null}
        </TabsContent>

        {hasConfig ? (
          <TabsContent
            value="config"
            className="min-h-0 flex-1 overflow-auto p-4"
          >
            <PluginConfigTab detail={detail} />
          </TabsContent>
        ) : null}

        {detail.usage ? (
          <TabsContent
            value="agent"
            className="min-h-0 flex-1 overflow-auto p-4"
          >
            <MessageResponse className="text-sm">
              {detail.usage}
            </MessageResponse>
          </TabsContent>
        ) : null}

        <TabsContent
          value="develop"
          className="min-h-0 flex-1 space-y-3 overflow-auto p-4"
        >
          {diagnostics.length > 0 ? (
            <div className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs">
              {diagnostics.map((item, index) => (
                <p key={`${item.location}-${index}`}>
                  <strong>{item.location}:</strong> {item.message}
                </p>
              ))}
            </div>
          ) : null}

          <Card title={t("sourceInfoTitle")}>
            <dl className="space-y-1.5 text-xs">
              <div className="flex items-start gap-2">
                <dt className="w-20 shrink-0 text-muted-foreground">ID</dt>
                <dd className="min-w-0 flex-1 break-all font-mono">{id}</dd>
              </div>
              {enginesBerth ? (
                <div className="flex items-start gap-2">
                  <dt className="w-20 shrink-0 text-muted-foreground">Berth</dt>
                  <dd className="min-w-0 flex-1 font-mono">{enginesBerth}</dd>
                </div>
              ) : null}
              {source ? (
                <div className="flex items-start gap-2">
                  <dt className="w-20 shrink-0 text-muted-foreground">
                    {t("sourceLabel")}
                  </dt>
                  <dd className="min-w-0 flex-1 break-all font-mono">
                    {source}
                  </dd>
                </div>
              ) : null}
              {rev ? (
                <div className="flex items-center gap-2">
                  <dt className="w-20 shrink-0 text-muted-foreground">
                    {t("revLabel")}
                  </dt>
                  <dd className="flex items-center gap-1 font-mono">
                    <GitBranch className="h-3 w-3 text-muted-foreground" />
                    {rev.slice(0, 12)}
                  </dd>
                </div>
              ) : null}
            </dl>
          </Card>

          {onDevice ? (
            <Card title={t("packageDir")}>
              <p className="break-all font-mono text-xs text-muted-foreground">
                {detail.directory}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7"
                  onClick={() => void openPath(detail.directory)}
                >
                  <FolderOpen className="mr-1.5 h-3.5 w-3.5" />
                  {t("openPackageDir")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7"
                  onClick={() =>
                    void openFilePreview(
                      `${detail.directory.replace(/[\\/]+$/, "")}/tool.json`
                    )
                  }
                >
                  <FileJson className="mr-1.5 h-3.5 w-3.5" />
                  {t("openManifest")}
                </Button>
                {onPack && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7"
                    onClick={onPack}
                  >
                    <Package className="mr-1.5 h-3.5 w-3.5" />
                    {t("pack")}
                  </Button>
                )}
              </div>
              <p className="mt-3 text-xs text-muted-foreground">
                {t("contributes")}
              </p>
              <p className="font-mono text-xs">
                {contributes.join(", ") || "-"}
              </p>
            </Card>
          ) : null}

          {onDevice ? (
            <PluginStorageCard
              key={id}
              pluginId={id}
              initialDirectory={detail.stateDirectory}
              initialFiles={detail.stateFiles}
            />
          ) : null}

          {editable && !fromSource ? (
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-destructive hover:text-destructive"
              onClick={onRemove}
            >
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
              {t("dangerTitle")}
            </Button>
          ) : null}
        </TabsContent>
      </Tabs>
    </>
  )
}
