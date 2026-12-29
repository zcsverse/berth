"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Plus, SlidersHorizontal } from "lucide-react"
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
import { findAgentProfile, useAgentProfiles } from "@/hooks/use-agent-profiles"
import {
  DEFAULT_EXPERT,
  saveExpertRuntime,
  type ExpertRuntimeConfig,
} from "@/lib/agent/berth-group"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { createExpert } from "./expert-catalog"
import { useExpertRuntimeStore } from "./expert-runtime-store"
import { openExpertTab } from "./thread-workspace-tabs"

const HEADER_BUTTON =
  "flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"

/** 侧栏专家页顶栏「＋」：新建专家，建好后在中间工作区打开编辑器 Tab。 */
export function ExpertNewButton() {
  const t = useTranslations("BerthTasks.group.members")
  const [creating, setCreating] = useState(false)
  return (
    <Popover open={creating} onOpenChange={setCreating}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-expert-new
          aria-label={t("newExpert")}
          title={t("newExpert")}
          className={HEADER_BUTTON}
        >
          <Plus aria-hidden="true" className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-2">
        <ExpertCreateForm
          onCreated={(id) => {
            setCreating(false)
            openExpertTab(id)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

/** 侧栏顶栏「新建专家」：输入 id 回车即建。 */
function ExpertCreateForm({ onCreated }: { onCreated: (id: string) => void }) {
  const t = useTranslations("ExpertsSettings")
  const [newId, setNewId] = useState("")
  return (
    <form
      className="flex gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        const id = newId.trim()
        if (!id) return
        createExpert(id)
          .then((created) => {
            setNewId("")
            onCreated(created)
          })
          .catch((cause: unknown) => toast.error(toErrorMessage(cause)))
      }}
    >
      <Input
        autoFocus
        className="h-8"
        value={newId}
        placeholder={t("newIdPlaceholder")}
        onChange={(event) => setNewId(event.target.value)}
      />
      <Button
        size="sm"
        variant="outline"
        type="submit"
        disabled={!newId.trim()}
      >
        <Plus className="mr-1.5 h-3.5 w-3.5" />
        {t("create")}
      </Button>
    </form>
  )
}

/** 「Agent · 模型」；没有名字的 Agent 显示 id。 */
export function agentModelLabel(
  agents: Parameters<typeof findAgentProfile>[0],
  agent: string | null | undefined,
  model: string | null | undefined
) {
  if (!agent) return ""
  const name = findAgentProfile(agents, agent)?.name ?? agent
  return model ? `${name} · ${model}` : name
}

/** 配置里的模型：走服务商的在 `model`，Agent 自己的模型在启动项 `model`。 */
export function configModel(
  config: Partial<ExpertRuntimeConfig> | null | undefined
) {
  const own = config?.inputs?.model
  return config?.model || (typeof own === "string" ? own : null) || null
}

/** 侧栏专家页顶栏：这台设备上，没有单独配 Agent 的专家用哪个 Agent、模型和目录。 */
export function ExpertDefaultsButton() {
  const t = useTranslations("BerthTasks.group.defaults")
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("button")}
          title={t("button")}
          className={HEADER_BUTTON}
        >
          <SlidersHorizontal aria-hidden="true" className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3 p-3">
        <ExpertDefaultsForm onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

function ExpertDefaultsForm({ onClose }: { onClose: () => void }) {
  const t = useTranslations("BerthTasks.group.defaults")
  const { agents } = useAgentProfiles(0)
  const current = useExpertRuntimeStore((state) => state.defaultConfig)
  const reload = useExpertRuntimeStore((state) => state.reloadGlobal)
  const [chosen, setChosen] = useState<string | null>(null)
  const agent = chosen ?? current?.agent ?? ""

  const save = async (patch: Partial<ExpertRuntimeConfig>) => {
    const response = await saveExpertRuntime({
      ...current,
      ...patch,
      expert: DEFAULT_EXPERT,
      scope: "local",
    })
    if (!response.ok) throw new Error(response.error.message)
    await reload()
  }

  const changeDirectory = (value: string) =>
    save({
      defaultTarget: value === "home" ? { kind: "globalDefault" } : null,
    }).catch((error) => toast.error(toErrorMessage(error)))

  const field = (label: string, control: React.ReactNode) => (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] font-medium text-muted-foreground">
        {label}
      </span>
      {control}
    </div>
  )
  return (
    <>
      <div className="space-y-0.5">
        <div className="text-xs font-medium">{t("title")}</div>
        <div className="truncate text-[11px] text-muted-foreground">
          {agentModelLabel(agents, current?.agent, configModel(current))}
        </div>
      </div>
      {field(
        t("directory"),
        <Select
          value={
            current?.defaultTarget?.kind === "globalDefault" ? "home" : "follow"
          }
          onValueChange={(value) => void changeDirectory(value)}
        >
          <SelectTrigger
            size="sm"
            aria-label={t("directory")}
            className="h-8 w-full text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="start">
            <SelectItem value="follow" className="text-xs">
              {t("followProject")}
            </SelectItem>
            <SelectItem value="home" className="text-xs">
              {t("home")}
            </SelectItem>
          </SelectContent>
        </Select>
      )}
      {field(
        t("agent"),
        <Select value={agent} onValueChange={setChosen}>
          <SelectTrigger
            size="sm"
            aria-label={t("agent")}
            className="h-8 w-full text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="start">
            {agents
              .filter((item) => item.acp)
              .map((item) => (
                <SelectItem key={item.id} value={item.id} className="text-xs">
                  {item.name}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      )}
      {agent ? (
        <AgentLaunchShelfContent
          key={agent}
          agentId={agent}
          workingDirectory="/"
          expert={DEFAULT_EXPERT}
          saved={current?.agent === agent ? current : {}}
          onClose={onClose}
          launchLabel={t("apply")}
          launch={(choice) =>
            save({
              agent,
              inputs: choice.agentLaunchInputs,
              provider: choice.providerId,
              model: choice.modelId,
            })
          }
        />
      ) : null}
    </>
  )
}
