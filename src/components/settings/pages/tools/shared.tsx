"use client"

import { useEffect, type ReactNode } from "react"
import { AlertTriangle, Check, Download, Loader2, Package } from "lucide-react"
import { useTranslations } from "next-intl"

import { AgentProfileIcon } from "@/components/agents/profile/agent-profile-icon"
import { Button } from "@/components/ui/button"
import type { ToolAccess, ToolAssetSummary } from "@/lib/transport/tool-assets"
import { cn } from "@/lib/utils"
import {
  programReady,
  useToolsSettingsStore,
} from "@/stores/tools-settings-store"

/** 官方插件仓库 URL，用于区分来源标签。 */
export const OFFICIAL_REPO_URL = "https://github.com/zcsverse/berth-plugins"

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** 从字符串或 `{ "zh-CN": ..., "en": ... }` 对象中按当前语言取展示文本。 */
export function resolveLocalized(
  value: string | Record<string, string> | null | undefined,
  locale: string
): string {
  if (!value) return ""
  if (typeof value === "string") return value
  const candidates = locale.startsWith("zh")
    ? [locale, "zh-CN", "zh", "en"]
    : [locale, "en", "zh-CN"]
  for (const lang of candidates) {
    if (typeof value[lang] === "string" && value[lang].trim()) {
      return value[lang]
    }
  }
  const first = Object.values(value).find(
    (entry) => typeof entry === "string" && entry.trim()
  )
  return first ?? ""
}

/** 识别插件来源类型：official / custom / local。 */
export function classifySource(
  source: string | null | undefined
): "official" | "custom" | "local" {
  if (!source) return "local"
  if (source.startsWith(OFFICIAL_REPO_URL)) return "official"
  return "custom"
}

/** 设置页的一张卡片：标题行可带操作按钮。 */
export function Card({
  title,
  description,
  action,
  children,
}: {
  title: string
  description?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="rounded-lg border p-4 text-sm">
      <div className="mb-2 flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h4 className="font-semibold">{title}</h4>
          {description ? (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {description}
            </p>
          ) : null}
        </div>
        {action ? <div className="ml-auto shrink-0">{action}</div> : null}
      </div>
      {children}
    </section>
  )
}

/** 插件图标：包内 icon.svg|png，没有时用通用包图标。`src` 给未安装的仓库条目直接传 data URL。 */
export function PluginIcon({
  id,
  name,
  src,
  large,
}: {
  id: string
  name: string
  src?: string | null
  large?: boolean
}) {
  const box = cn(
    "flex shrink-0 items-center justify-center rounded-md bg-muted",
    large ? "h-10 w-10" : "h-7 w-7"
  )
  const img = large ? "h-7 w-7" : "h-5 w-5"
  const fallback = (
    <span className={box} aria-hidden>
      <Package
        className={cn("text-muted-foreground", large ? "h-5 w-5" : "h-4 w-4")}
      />
    </span>
  )
  if (src !== undefined) {
    return src ? (
      <span className={box}>
        {/* eslint-disable-next-line @next/next/no-img-element -- data URL 本地图标 */}
        <img
          src={src}
          alt=""
          aria-hidden
          className={cn("object-contain", img)}
        />
      </span>
    ) : (
      fallback
    )
  }
  return (
    <span className={box}>
      <AgentProfileIcon
        agentId={id}
        device={0}
        name={name}
        className={img}
        fallback={
          <Package
            className={cn(
              "text-muted-foreground",
              large ? "h-5 w-5" : "h-4 w-4"
            )}
          />
        }
      />
    </span>
  )
}

/** 插件声明的程序：装没装、能不能跑、有没有新版本；没装可运行包内安装脚本。 */
export function InstallStatus({ toolId }: { toolId: string }) {
  const t = useTranslations("ToolsSettings")
  const program = useToolsSettingsStore((state) => state.programs[toolId])
  const loadProgram = useToolsSettingsStore((state) => state.loadProgram)
  const updateCheck = useToolsSettingsStore(
    (state) => state.updateChecks[toolId]
  )
  const checkUpdate = useToolsSettingsStore((state) => state.checkUpdate)
  const run = useToolsSettingsStore((state) => state.installs[toolId])
  const runInstall = useToolsSettingsStore((state) => state.runInstall)
  const installing = !!run?.running
  const info = program && !("error" in program) ? program : null
  const installed = programReady(program)

  useEffect(() => {
    if (program === undefined) void loadProgram(toolId)
  }, [loadProgram, program, toolId])

  useEffect(() => {
    if (installed && updateCheck === undefined) void checkUpdate(toolId)
  }, [checkUpdate, installed, toolId, updateCheck])

  const updateButton = (
    <Button
      size="sm"
      variant="outline"
      className="h-6 px-2 text-xs"
      onClick={() => void runInstall(toolId, true)}
      disabled={installing}
    >
      {installing ? (
        <Loader2 className="mr-1 h-3 w-3 animate-spin" />
      ) : (
        <Download className="mr-1 h-3 w-3" />
      )}
      {installing ? t("programUpdating") : t("programUpdate")}
    </Button>
  )
  let updateLine: ReactNode = null
  if (installed) {
    if (updateCheck === undefined) {
      updateLine = <span>{t("updateChecking")}</span>
    } else if (updateCheck && "error" in updateCheck) {
      updateLine = (
        <span className="break-all">
          {t("updateCheckFailed", { error: updateCheck.error })}
        </span>
      )
    } else if (updateCheck?.updateAvailable) {
      updateLine = (
        <>
          <span className="text-amber-600 dark:text-amber-500">
            {t("updateAvailable", { version: updateCheck.latest })}
          </span>
          {info?.canUpdate ? updateButton : null}
        </>
      )
    } else if (updateCheck) {
      updateLine = <span>{t("upToDate")}</span>
    } else if (info?.canUpdate) {
      updateLine = updateButton
    }
  }

  let status: ReactNode
  if (program === undefined) {
    status = (
      <p className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t("programChecking")}
      </p>
    )
  } else if (!info) {
    status = (
      <p className="break-all text-destructive">
        {program && "error" in program ? program.error : null}
      </p>
    )
  } else if (installed) {
    status = (
      <>
        <p className="flex items-center gap-2">
          <Check className="h-4 w-4 shrink-0 text-emerald-600" />
          {info.version
            ? t("programInstalledVersion", { version: info.version })
            : t("programInstalled")}
        </p>
        {info.path ? (
          <p className="mt-1 truncate pl-6 text-xs text-muted-foreground">
            {info.path}
          </p>
        ) : null}
        {updateLine ? (
          <div className="mt-1 flex flex-wrap items-center gap-2 pl-6 text-xs text-muted-foreground">
            {updateLine}
          </div>
        ) : null}
      </>
    )
  } else if (info.installed) {
    status = (
      <p className="flex items-start gap-2 text-amber-600 dark:text-amber-500">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <span className="break-all">
          {t("programBroken", { error: info.runtimeError ?? "" })}
        </span>
      </p>
    )
  } else {
    status = (
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-muted-foreground">{t("programMissing")}</p>
        {info.installScript ? (
          <Button
            size="sm"
            onClick={() => void runInstall(toolId, false)}
            disabled={installing}
          >
            {installing ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="mr-1.5 h-3.5 w-3.5" />
            )}
            {installing ? t("programInstalling") : t("programInstall")}
          </Button>
        ) : null}
      </div>
    )
  }

  return (
    <Card title={t("programTitle")}>
      {status}
      {installing && installed ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {t("updateRestartHint")}
        </p>
      ) : null}
      {installing && run?.log ? (
        <p className="mt-2 truncate text-xs text-muted-foreground">{run.log}</p>
      ) : null}
      {run?.error ? (
        <p className="mt-2 break-all text-xs text-destructive">{run.error}</p>
      ) : null}
    </Card>
  )
}

/** 版本号比较：`next` 比 `current` 新。 */
export function isNewerVersion(
  next: string | null | undefined,
  current: string | null | undefined
): boolean {
  // ponytail: 按数字段比，不认 `1.0.0-beta` 这类预发布后缀；插件用上了再换 semver
  return (
    !!next &&
    !!current &&
    next.localeCompare(current, "en", { numeric: true }) > 0
  )
}

/** 插件能不能在这里更新到来源的最新版。 */
function canUpdate(tool: ToolAssetSummary, access: ToolAccess): boolean {
  return (
    !!tool.source &&
    !tool.fromSource &&
    tool.installed !== false &&
    (!tool.hub?.managed || access.manage)
  )
}

/** 插件自己的新版本；`unknown` 是来源不在任何插件仓库里，只能直接去取。 */
export function usePluginUpdate(
  tool: ToolAssetSummary,
  access: ToolAccess
): { version: string } | "unknown" | null {
  const latest = useToolsSettingsStore((state) => state.latestPlugins)
  if (!latest || !tool.source || !canUpdate(tool, access)) return null
  const version = latest[tool.source]
  if (version === undefined) return "unknown"
  return isNewerVersion(version, tool.version) ? { version } : null
}

/** 左栏每行的第二行：插件自己的版本与状态；它用到的程序在详情里看。 */
export function ToolStatusLine({
  tool,
  access,
}: {
  tool: ToolAssetSummary
  access: ToolAccess
}) {
  const t = useTranslations("ToolsSettings")
  const update = usePluginUpdate(tool, access)
  const missing = tool.installed === false
  const parts = [
    tool.version ? `v${tool.version}` : null,
    missing
      ? t("statusMissing")
      : tool.hub?.requires
        ? t("hubRequires", { range: tool.hub.requires })
        : null,
    update && update !== "unknown"
      ? t("statusUpdate", { version: update.version })
      : null,
    !missing && tool.diagnostics.length > 0
      ? t("issueCount", { count: tool.diagnostics.length })
      : null,
  ].filter((part) => part !== null)
  return parts.map((part, index) => (
    <span
      key={part}
      className={cn(
        (index > 0 || !tool.version) && "text-amber-600 dark:text-amber-500"
      )}
    >
      {index > 0 ? " · " : null}
      {part}
    </span>
  ))
}
