"use client"

import { useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { ArrowUpRight, RotateCcw } from "lucide-react"
import { AgentLaunchShelfContent } from "@/components/layout/sidebar/agent-launch"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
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
  promoteExpertToGlobal,
  saveExpertRuntime,
  setExpertConfig,
  type ExpertRuntimeEntry,
  type ExpertRuntimeSource,
  type GroupEvent,
  type WorkspaceTarget,
} from "@/lib/agent/berth-group"
import { toast } from "@/lib/notify"
import { deviceOf } from "@/lib/transport/device"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  useExpertConfigList,
  useExpertConfigs,
  useExpertRuntimeStore,
} from "./group-experts"
import type { MemberRow } from "./group-model"
import { MemberSessions } from "./member-sessions"

/** 生效来源轻量标签（全局默认 / 本机覆盖 / 项目覆盖）。 */
export function RuntimeSourceBadge({
  source,
}: {
  source: ExpertRuntimeSource
}) {
  const t = useTranslations("BerthTasks.group.memberSettings")
  if (!source) return null
  const label =
    source === "project"
      ? t("sourceProject")
      : source === "local"
        ? t("sourceLocal")
        : t("sourceGlobal")
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-medium",
        source === "local"
          ? "bg-primary/15 text-primary"
          : source === "project"
            ? "bg-accent text-accent-foreground"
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
  onSaved,
}: {
  expertId: string
  entry: ExpertRuntimeEntry | null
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

  const [scope, setScope] = useState<"global" | "local">("global")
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
      await useExpertRuntimeStore.getState().reloadAll()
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
                onClick={() => handleScopeChange(item)}
                className={cn(
                  "rounded px-2 py-0.5 text-[11px] transition-colors",
                  scope === item
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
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
            void useExpertRuntimeStore.getState().reloadAll()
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

/**
 * 项目级「Agent / 模型」（单聊顶栏「Agent 与会话」里）：
 * 支持项目级覆盖与一键「设为全局默认」。
 */
export function ExpertSettings({
  folderId,
  expert,
  agent,
  addable,
  workingDirectory,
  onSaved,
}: {
  folderId: number
  expert: string
  /** 专家现在用的 Agent；未配置为 null。 */
  agent: string | null
  addable: readonly { id: string; name: string }[]
  workingDirectory: string
  onSaved: () => void
}) {
  const t = useTranslations("BerthTasks.group.memberSettings")
  const [chosen, setChosen] = useState(agent ?? addable[0]?.id ?? "")
  const [promoting, setPromoting] = useState(false)

  const handlePromote = async () => {
    setPromoting(true)
    try {
      const response = await promoteExpertToGlobal(expert, folderId)
      if (!response.ok) {
        toast.error(response.error.message)
        return
      }
      await useExpertRuntimeStore.getState().reloadAll()
      onSaved()
    } finally {
      setPromoting(false)
    }
  }

  return (
    <div data-expert-settings={expert} className="grid gap-1.5 py-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-muted-foreground">{t("agent")}</span>
        {agent ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={promoting}
            onClick={() => void handlePromote()}
            className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <ArrowUpRight aria-hidden="true" className="size-3" />
            {t("promoteToGlobal")}
          </Button>
        ) : null}
      </div>
      <select
        data-expert-settings-agent
        aria-label={t("agent")}
        className="h-7 rounded-md border bg-background px-2 text-xs text-foreground"
        value={chosen}
        onChange={(event) => setChosen(event.target.value)}
      >
        {addable.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
      {agent && chosen !== agent ? (
        <p className="text-[11px] text-muted-foreground">{t("newSession")}</p>
      ) : null}
      {chosen ? (
        <AgentLaunchShelfContent
          key={chosen}
          agentId={chosen}
          workingDirectory={workingDirectory}
          folderId={folderId}
          expert={expert}
          onClose={onSaved}
          launchLabel={t("apply")}
          launch={async (choice) => {
            const response = await setExpertConfig(folderId, expert, chosen, {
              inputs: choice.agentLaunchInputs,
              provider: choice.providerId,
              model: choice.modelId,
            })
            if (!response.ok) throw new Error(response.error.message)
          }}
        />
      ) : null}
    </div>
  )
}

/**
 * 单聊顶栏「Agent 与会话」：专家可在这里换 Agent / 模型（存进本空间的专家配置，见 {@link ExpertSettings}），
 * 在这份对话里待过的成员列出它的会话。专家的私聊在主项目目录运行。
 */
export function ChatSettings({
  folderId,
  expert,
  row,
  events,
  onSaved,
}: {
  folderId: number
  /** 是专家时为它的 id；spawn 的 worker、旧成员为 null（只看会话）。 */
  expert: string | null
  /** 它在这份对话里的成员行；还没进来为 null。 */
  row: MemberRow | null
  events: readonly GroupEvent[]
  onSaved: () => void
}) {
  const t = useTranslations("BerthTasks.group.members.sessions")
  const [open, setOpen] = useState(false)
  const { agents } = useAgentProfiles(deviceOf(folderId))
  const addable = useMemo(() => agents.filter((agent) => agent.acp), [agents])
  const configs = useExpertConfigList(folderId)
  const root = useAppWorkspaceStore(
    (state) => state.allFolders.find((folder) => folder.id === folderId)?.path
  )
  if (!(expert && root) && !row) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-chat-settings
          className="rounded px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("toggle")}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-[70vh] w-96 overflow-y-auto p-3"
      >
        {expert && root ? (
          <ExpertSettings
            folderId={folderId}
            expert={expert}
            agent={configs[expert]?.agent ?? null}
            addable={addable}
            workingDirectory={root}
            onSaved={() => {
              setOpen(false)
              void useExpertConfigs.getState().reload(folderId)
              void useExpertRuntimeStore.getState().reloadAll()
              onSaved()
            }}
          />
        ) : null}
        {row ? (
          <MemberSessions row={row} folderId={folderId} events={events} />
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
