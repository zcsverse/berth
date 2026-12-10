"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { X } from "lucide-react"
import { create } from "zustand"
import { toast } from "@/lib/notify"
import {
  controlAcpMember,
  ensureGroupWatch,
  listExpertConfigs,
  openExpertDm,
  PROJECT_GROUP,
  postToMember,
} from "@/lib/agent/berth-group"
import { showProjectHome } from "@/lib/workspace/project-home"
import { cn } from "@/lib/utils"
import { useGroupWorkspaceStore } from "@/stores/group-workspace-store"
import { useExperts } from "@/components/project-management/group/expert-editor"
import { deviceOf } from "@/lib/transport/device"
import { useExpertConfigList } from "@/components/project-management/group/group-experts"
import { delegationProgress } from "@/components/project-management/group/group-model"
import { GroupPermissions } from "@/components/project-management/group/group-permissions"
import { useTaskGroup } from "@/components/project-management/group/use-task-group"

/** 插件 `agent.run` 发出的一次委托：发进专家私聊账本的那条消息。 */
interface AgentRun {
  folderId: number
  plugin: string
  expert: string
  /** 私聊账本的群键。 */
  group: string
  seq: number
  label: string
}

/** 本次打开 Berth 期间插件发出的委托；只给状态条用，权威记录在私聊账本里。 */
const useAgentRuns = create<{ runs: AgentRun[] }>(() => ({ runs: [] }))

/** 每个空间「交给 Agent」默认发给哪位专家：本机偏好，存 localStorage。 */
const targetKey = (folderId: number) => `berth.agentRun.target.${folderId}`

function storedTarget(folderId: number) {
  try {
    return localStorage.getItem(targetKey(folderId))
  } catch {
    return null
  }
}

function setTarget(folderId: number, expert: string) {
  try {
    localStorage.setItem(targetKey(folderId), expert)
  } catch {
    // 存不下只影响下次的默认值
  }
}

/** 发给谁：记住的那位（仍配着 Agent），否则第一位配了 Agent 的专家；都没有为 null。 */
async function targetExpert(folderId: number) {
  const response = await listExpertConfigs(folderId)
  if (!response.ok) throw new Error(response.error.message)
  const ready = response.result.experts
    .filter((entry) => entry.config)
    .map((entry) => entry.id)
  const stored = storedTarget(folderId)
  return stored && ready.includes(stored) ? stored : (ready[0] ?? null)
}

/**
 * 插件页的 `agent.run`：把请求发进默认专家的私聊（后台 ACP 成员接活，不碰终端），
 * 进度与审批显示在该插件页底部的 {@link AgentRunStrip}。
 */
export function useRunAgent(folderId: number | null, plugin: string) {
  const t = useTranslations("AgentRun")
  return useCallback(
    async (input: { prompt: string; label?: string }) => {
      const text = input.prompt.trim()
      if (!text) throw new Error("prompt is required")
      if (folderId == null) throw new Error(t("noProject"))
      const expert = await targetExpert(folderId)
      if (!expert) {
        toast.error(t("noExpert"))
        throw new Error(t("noExpert"))
      }
      const dm = await openExpertDm(folderId, expert)
      if (!dm.ok) throw new Error(dm.error.message)
      const posted = await postToMember(folderId, dm.result.name, expert, text)
      if (!posted.ok) throw new Error(posted.error.message)
      void ensureGroupWatch(folderId).catch(() => {})
      const run: AgentRun = {
        folderId,
        plugin,
        expert,
        group: dm.result.name,
        seq: posted.result.seq,
        label: input.label?.trim() || text.split("\n")[0].slice(0, 60),
      }
      useAgentRuns.setState((state) => ({ runs: [...state.runs, run] }))
      return { seq: run.seq }
    },
    [folderId, plugin, t]
  )
}

/** 首页切到项目群并聚焦该专家。 */
export function showExpert(folderId: number, expert: string) {
  const store = useGroupWorkspaceStore.getState()
  store.selectGroup(folderId, PROJECT_GROUP)
  store.setFocusedMember(expert)
  showProjectHome()
}

/** 插件页底部：该插件最近一次委托的进度、它的审批、改默认专家；没有委托时不占位置。 */
export function AgentRunStrip({
  folderId,
  plugin,
}: {
  folderId: number | null
  plugin: string
}) {
  const run = useAgentRuns(
    (state) =>
      state.runs
        .filter((item) => item.folderId === folderId && item.plugin === plugin)
        .slice(-1)[0]
  )
  return run ? <RunStatus key={`${run.group}:${run.seq}`} run={run} /> : null
}

function RunStatus({ run }: { run: AgentRun }) {
  const t = useTranslations("AgentRun")
  const group = useTaskGroup(run.folderId, true, run.group)
  const { catalog } = useExperts(deviceOf(run.folderId))
  const configs = useExpertConfigList(run.folderId)
  const progress = delegationProgress(group.events, group.delivery)(run.seq)
  const state = progress?.state ?? "queued"
  const working = state === "working" || state === "queued"
  const nameOf = (id: string) =>
    catalog?.experts.find((entry) => entry.id === id)?.expert.name || id
  const ready = Object.keys(configs).filter((id) => configs[id])
  const dismiss = () =>
    useAgentRuns.setState((current) => ({
      runs: current.runs.filter((item) => item !== run),
    }))
  return (
    <div
      data-agent-run={run.seq}
      className="shrink-0 border-t border-border/60 bg-background text-xs"
    >
      <GroupPermissions
        folderId={run.folderId}
        group={run.group}
        events={group.events}
        members={group.members}
        onAnswered={group.refresh}
      />
      <div className="flex min-w-0 items-center gap-2 px-3 py-1.5">
        <span
          aria-hidden="true"
          className={cn(
            "size-2 shrink-0 rounded-full",
            working
              ? "animate-pulse bg-primary"
              : state === "done"
                ? "bg-chart-4"
                : "bg-muted-foreground/50"
          )}
        />
        <span className="shrink-0 text-muted-foreground">
          {t(
            `state.${working ? state : state === "done" ? "done" : "stopped"}`,
            {
              name: nameOf(run.expert),
            }
          )}
        </span>
        <span className="min-w-0 flex-1 truncate" title={run.label}>
          {run.label}
        </span>
        <button
          type="button"
          className="shrink-0 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => showExpert(run.folderId, run.expert)}
        >
          {t("view")}
        </button>
        {working ? (
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() =>
              void controlAcpMember(
                run.folderId,
                run.group,
                run.expert,
                "stop"
              ).then(group.refresh)
            }
          >
            {t("stop")}
          </button>
        ) : null}
        {ready.length > 1 ? (
          <select
            aria-label={t("target")}
            title={t("target")}
            defaultValue={storedTarget(run.folderId) ?? run.expert}
            className="shrink-0 rounded border-0 bg-transparent px-1 py-0.5 text-muted-foreground hover:bg-accent"
            onChange={(event) => setTarget(run.folderId, event.target.value)}
          >
            {ready.map((id) => (
              <option key={id} value={id}>
                {t("sendTo", { name: nameOf(id) })}
              </option>
            ))}
          </select>
        ) : null}
        {working ? null : (
          <button
            type="button"
            aria-label={t("dismiss")}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={dismiss}
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        )}
      </div>
    </div>
  )
}
