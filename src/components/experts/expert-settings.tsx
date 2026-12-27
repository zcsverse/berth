"use client"

import { useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { RotateCcw } from "lucide-react"
import { AgentLaunchShelfContent } from "@/components/layout/sidebar/agent-launch"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useAgentProfiles } from "@/hooks/use-agent-profiles"
import {
  clearExpertLocalOverride,
  getGlobalDefaultDir,
  saveExpertRuntime,
  type ExpertRuntimeEntry,
  type ExpertRuntimeSource,
  type WorkspaceTarget,
} from "@/lib/agent/berth-group"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useExpertRuntimeStore } from "./group-experts"

/** 生效来源轻量标签（全局默认 / 本机覆盖）。 */
export function RuntimeSourceBadge({
  source,
}: {
  source: ExpertRuntimeSource
}) {
  const t = useTranslations("BerthTasks.group.memberSettings")
  if (!source) return null
  const label = source === "local" ? t("sourceLocal") : t("sourceGlobal")
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-medium",
        source === "local"
          ? "bg-primary/15 text-primary"
          : "bg-muted text-muted-foreground"
      )}
    >
      {label}
    </span>
  )
}

/**
 * 全局专家运行配置面板（嵌入专家编辑器）：
 * 支持编辑全局默认（跨设备同步）或本机覆盖（仅本机），含默认运行目录 `defaultTarget` 与一键清除本机覆盖。
 */
export function ExpertRuntimePanel({
  expertId,
  entry,
  readOnly = false,
  onSaved,
}: {
  expertId: string
  entry: ExpertRuntimeEntry | null
  /** 专家来自 Hub 而本机不能改：全局默认跟着专家走，只能设本机覆盖。 */
  readOnly?: boolean
  onSaved?: () => void
}) {
  const t = useTranslations("BerthTasks.group.memberSettings")
  const { agents } = useAgentProfiles(0)
  const addable = useMemo(() => agents.filter((agent) => agent.acp), [agents])
  const allFolders = useAppWorkspaceStore((state) => state.allFolders)
  const projectFolders = useMemo(() => {
    const seen = new Set<string>()
    return allFolders.filter((folder) => {
      if (folder.kind === "chat" || folder.id <= 0 || !folder.path) return false
      if (seen.has(folder.path)) return false
      seen.add(folder.path)
      return true
    })
  }, [allFolders])

  const [chosenScope, setScope] = useState<"global" | "local">("global")
  const scope = readOnly ? "local" : chosenScope
  const [resolvedHome, setResolvedHome] = useState("")
  const [clearing, setClearing] = useState(false)

  useEffect(() => {
    let mounted = true
    void getGlobalDefaultDir().then((res) => {
      if (mounted && res.ok) setResolvedHome(res.result.resolved)
    })
    return () => {
      mounted = false
    }
  }, [])

  const scopeConfig =
    scope === "local" ? entry?.localOverride : entry?.globalConfig
  const effectiveConfig = scopeConfig ?? entry?.config ?? null

  const [chosenAgent, setChosenAgent] = useState(
    effectiveConfig?.agent ?? addable[0]?.id ?? ""
  )
  const [targetKind, setTargetKind] = useState<
    "globalDefault" | "project" | "localPath"
  >(effectiveConfig?.defaultTarget?.kind ?? "globalDefault")
  const [targetProjectName, setTargetProjectName] = useState(
    effectiveConfig?.defaultTarget?.kind === "project"
      ? effectiveConfig.defaultTarget.name
      : (projectFolders[0]?.name ?? "")
  )
  const [targetLocalPath, setTargetLocalPath] = useState(
    effectiveConfig?.defaultTarget?.kind === "localPath"
      ? effectiveConfig.defaultTarget.path
      : ""
  )

  const handleScopeChange = (nextScope: "global" | "local") => {
    setScope(nextScope)
    const nextCfg =
      (nextScope === "local" ? entry?.localOverride : entry?.globalConfig) ??
      entry?.config ??
      null
    if (nextCfg?.agent) setChosenAgent(nextCfg.agent)
    const dt = nextCfg?.defaultTarget
    setTargetKind(dt?.kind ?? "globalDefault")
    if (dt?.kind === "project") setTargetProjectName(dt.name)
    if (dt?.kind === "localPath") setTargetLocalPath(dt.path)
  }

  const buildDefaultTarget = (): WorkspaceTarget | null => {
    if (targetKind === "globalDefault") return { kind: "globalDefault" }
    if (targetKind === "project" && targetProjectName.trim()) {
      return { kind: "project", name: targetProjectName.trim() }
    }
    if (targetKind === "localPath" && targetLocalPath.trim()) {
      return { kind: "localPath", path: targetLocalPath.trim() }
    }
    return { kind: "globalDefault" }
  }

  const handleClearLocal = async () => {
    setClearing(true)
    try {
      const response = await clearExpertLocalOverride(expertId)
      if (!response.ok) {
        toast.error(response.error.message)
        return
      }
      await useExpertRuntimeStore.getState().reloadGlobal()
      setScope("global")
      onSaved?.()
    } finally {
      setClearing(false)
    }
  }

  const launchAgent = chosenAgent || addable[0]?.id || ""
  const workingDirectory = resolvedHome || "/"

  return (
    <section
      data-expert-runtime-panel={expertId}
      className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">
            {t("runtimeTitle")}
          </span>
          <RuntimeSourceBadge source={entry?.source ?? null} />
        </div>

        <div className="flex items-center gap-1.5">
          <div className="inline-flex rounded-md bg-muted p-0.5">
            {(["global", "local"] as const).map((item) => (
              <button
                key={item}
                type="button"
                disabled={readOnly && item === "global"}
                onClick={() => handleScopeChange(item)}
                className={cn(
                  "rounded px-2 py-0.5 text-[11px] transition-colors",
                  scope === item
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground enabled:hover:text-foreground disabled:opacity-50"
                )}
              >
                {item === "global" ? t("scopeGlobal") : t("scopeLocal")}
              </button>
            ))}
          </div>

          {entry?.localOverride ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={clearing}
              onClick={() => void handleClearLocal()}
              className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            >
              <RotateCcw aria-hidden="true" className="size-3" />
              {t("clearLocal")}
            </Button>
          ) : null}
        </div>
      </div>

      {/* 默认运行目录（WorkspaceTarget） */}
      <div className="grid gap-1.5 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-muted-foreground">
            {t("defaultTarget")}
          </span>
          <Select
            value={targetKind}
            onValueChange={(val) =>
              setTargetKind(val as "globalDefault" | "project" | "localPath")
            }
          >
            <SelectTrigger
              size="sm"
              aria-label={t("defaultTarget")}
              className="h-7 w-full rounded-md px-2 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="start">
              <SelectItem value="globalDefault" className="text-xs">
                {t("targetGlobalDefault")}
              </SelectItem>
              {projectFolders.length > 0 ? (
                <SelectItem value="project" className="text-xs">
                  {t("targetProject")}
                </SelectItem>
              ) : null}
              <SelectItem value="localPath" className="text-xs">
                {t("targetLocalPath")}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        {targetKind === "project" ? (
          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              {t("targetProject")}
            </span>
            <Select
              value={targetProjectName}
              onValueChange={setTargetProjectName}
            >
              <SelectTrigger
                size="sm"
                aria-label={t("targetProject")}
                className="h-7 w-full rounded-md px-2 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                {projectFolders.map((folder) => (
                  <SelectItem
                    key={folder.path}
                    value={folder.name}
                    className="text-xs"
                  >
                    {folder.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}

        {targetKind === "localPath" ? (
          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              {t("targetLocalPath")}
            </span>
            <Input
              value={targetLocalPath}
              onChange={(event) => setTargetLocalPath(event.target.value)}
              className="h-7 font-mono text-xs"
              aria-label={t("targetLocalPath")}
            />
          </div>
        ) : null}
      </div>

      {/* Agent 选择 + 复用启动栏模型与服务商配置 */}
      <div className="flex flex-col gap-1">
        <span className="text-[11px] text-muted-foreground">{t("agent")}</span>
        <Select value={launchAgent} onValueChange={setChosenAgent}>
          <SelectTrigger
            size="sm"
            aria-label={t("agent")}
            className="h-7 w-full rounded-md px-2 text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="start">
            {addable.map((item) => (
              <SelectItem key={item.id} value={item.id} className="text-xs">
                {item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {launchAgent ? (
        <AgentLaunchShelfContent
          key={`${scope}:${launchAgent}`}
          agentId={launchAgent}
          workingDirectory={workingDirectory}
          expert={expertId}
          onClose={() => {
            void useExpertRuntimeStore.getState().reloadGlobal()
            onSaved?.()
          }}
          launchLabel={t("apply")}
          launch={async (choice) => {
            const response = await saveExpertRuntime({
              expert: expertId,
              scope,
              agent: launchAgent,
              inputs: choice.agentLaunchInputs,
              provider: choice.providerId,
              model: choice.modelId,
              defaultTarget: buildDefaultTarget(),
            })
            if (!response.ok) throw new Error(response.error.message)
          }}
        />
      ) : null}
    </section>
  )
}
