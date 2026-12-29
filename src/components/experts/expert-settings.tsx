"use client"

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AgentLaunchShelfContent,
  FORM_ROW,
} from "@/components/layout/sidebar/agent-launch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { findAgentProfile, useAgentProfiles } from "@/hooks/use-agent-profiles"
import { useDirectoryPicker } from "@/hooks/use-directory-picker"
import {
  clearExpertLocalOverride,
  saveExpertRuntime,
  type ExpertRuntimeConfig,
  type ExpertRuntimeEntry,
  type WorkspaceTarget,
} from "@/lib/agent/berth-group"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useExpertRuntimeStore } from "./expert-runtime-store"

/** 一个专家的运行设置：`global` 写在专家文件里跟着共用，`local` 只在这台设备上，盖过共用的。 */
export interface RunDraft {
  scope: "global" | "local"
  /** 没有 `agent` 就是用默认的。 */
  config: Partial<ExpertRuntimeConfig>
}

/** 现在生效的那份。 */
export function runOf(entry: ExpertRuntimeEntry | null): RunDraft {
  return entry?.localOverride
    ? { scope: "local", config: entry.localOverride }
    : { scope: "global", config: entry?.globalConfig ?? {} }
}

/** 存下运行设置；改回「所有设备」时去掉这台设备自己的那份，否则共用的在这里不生效。 */
export async function saveRun(
  expert: string,
  { scope, config }: RunDraft,
  entry: ExpertRuntimeEntry | null,
  readOnly: boolean
) {
  if (scope === "local" || !readOnly) {
    const saved = await saveExpertRuntime({ ...config, expert, scope })
    if (!saved.ok) throw new Error(saved.error.message)
  }
  if (scope === "global" && entry?.localOverride) {
    const cleared = await clearExpertLocalOverride(expert)
    if (!cleared.ok) throw new Error(cleared.error.message)
  }
}

const DEFAULT = "default"
const OTHER = "other"

function targetValue(target: WorkspaceTarget | null | undefined) {
  if (!target) return DEFAULT
  if (target.kind === "project") return `project:${target.name}`
  return target.kind === "localPath" ? `path:${target.path}` : "home"
}

/** 新对话与定时待办默认怎么跑：用哪个 Agent（自己选了才有它的启动项）、在哪个目录、对哪些设备生效。 */
export function ExpertRunForm({
  expertId,
  entry,
  value,
  readOnly,
  onChange,
}: {
  expertId: string
  entry: ExpertRuntimeEntry | null
  value: RunDraft
  /** 专家来自 Hub 而本机不能改：共用的只能看，仍可以只给这台设备设。 */
  readOnly: boolean
  onChange: (next: RunDraft) => void
}) {
  const t = useTranslations("ExpertsSettings.run")
  const { agents } = useAgentProfiles(0)
  const defaultConfig = useExpertRuntimeStore((state) => state.defaultConfig)
  const allFolders = useAppWorkspaceStore((state) => state.allFolders)
  const projects = useMemo(
    () => [
      ...new Set(
        allFolders
          .filter((item) => item.kind !== "chat" && item.id > 0 && item.path)
          .map((item) => item.name)
      ),
    ],
    [allFolders]
  )
  const { pick, dialog } = useDirectoryPicker()

  const { scope, config } = value
  const [stored] = useState(value.config.agent)
  const disabled = readOnly && scope === "global"
  const set = (patch: Partial<ExpertRuntimeConfig>) =>
    onChange({ scope, config: { ...config, ...patch } })

  // 只在这台设备用默认：先看共用的那份选了什么
  const fallback =
    (scope === "local" ? entry?.globalConfig?.agent : null) ??
    defaultConfig?.agent
  const fallbackTarget =
    (scope === "local" ? entry?.globalConfig?.defaultTarget : null) ??
    defaultConfig?.defaultTarget
  const nameOf = (id: string) => findAgentProfile(agents, id)?.name ?? id

  const target = config.defaultTarget
  const targetLabel = (item: WorkspaceTarget | null | undefined) =>
    !item
      ? t("followProject")
      : item.kind === "project"
        ? item.name
        : item.kind === "localPath"
          ? item.path
          : t("home")
  // 选过的目录、这台设备上没有的项目也要列出来，才看得见现在是什么
  const extra =
    target?.kind === "localPath" ||
    (target?.kind === "project" && !projects.includes(target.name))
      ? target
      : null

  const changeDirectory = async (next: string) => {
    if (next === OTHER) {
      const path = await pick({
        from: target?.kind === "localPath" ? target.path : undefined,
      })
      if (path) set({ defaultTarget: { kind: "localPath", path } })
    } else if (next.startsWith("project:")) {
      set({ defaultTarget: { kind: "project", name: next.slice(8) } })
    } else if (next === "home") {
      set({ defaultTarget: { kind: "globalDefault" } })
    } else if (next === DEFAULT) {
      set({ defaultTarget: null })
    }
  }

  const row = (
    label: string,
    current: string,
    change: (next: string) => void,
    options: [string, string][],
    off = disabled
  ) => (
    <div className={FORM_ROW}>
      <span>{label}</span>
      <Select value={current} onValueChange={change} disabled={off}>
        <SelectTrigger size="sm" aria-label={label} className="h-8 text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" align="end">
          {options.map(([id, text]) => (
            <SelectItem key={id} value={id} className="text-xs">
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )

  return (
    <div data-expert-run={expertId}>
      {row(
        t("agent"),
        config.agent ?? DEFAULT,
        (next) =>
          onChange({
            scope,
            config: {
              // 模型和启动项跟着 Agent 走，换了就从头选
              ...(next === DEFAULT ? {} : { agent: next }),
              defaultTarget: target,
            },
          }),
        [
          [DEFAULT, t("default", { name: fallback ? nameOf(fallback) : "" })],
          ...agents
            .filter((item) => item.acp || item.id === config.agent)
            .map((item): [string, string] => [item.id, item.name]),
        ]
      )}
      {config.agent ? (
        <fieldset disabled={disabled} className="disabled:opacity-60">
          <AgentLaunchShelfContent
            key={`${scope}:${config.agent}`}
            agentId={config.agent}
            workingDirectory="/"
            expert={expertId}
            saved={config}
            onChoice={(choice, touched) => {
              // 读出来的初值不算修改；刚换的 Agent 除外，显示的就是要存的
              if (!touched && config.agent === stored) return
              set({
                inputs: choice.agentLaunchInputs,
                provider: choice.providerId,
                model: choice.modelId,
              })
            }}
          />
        </fieldset>
      ) : null}
      {row(
        t("directory"),
        targetValue(target),
        (next) => void changeDirectory(next),
        [
          [DEFAULT, t("default", { name: targetLabel(fallbackTarget) })],
          ["home", t("home")],
          ...projects.map((name): [string, string] => [
            `project:${name}`,
            name,
          ]),
          ...(extra
            ? [[targetValue(extra), targetLabel(extra)] as [string, string]]
            : []),
          [OTHER, t("other")],
        ]
      )}
      {row(
        t("applyTo"),
        scope,
        (next) => {
          const own =
            next === "local" ? entry?.localOverride : entry?.globalConfig
          onChange({
            scope: next === "local" ? "local" : "global",
            config: own ?? (next === "global" && readOnly ? {} : config),
          })
        },
        [
          ["global", t("allDevices")],
          ["local", t("thisDevice")],
        ],
        false
      )}
      {dialog}
    </div>
  )
}
