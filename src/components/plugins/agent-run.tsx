"use client"

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { X } from "lucide-react"
import { create } from "zustand"
import { Confirmation } from "@/components/ai-elements/confirmation"
import { useGlobalExpertRuntimes } from "@/components/project-management/group/group-experts"
import { delegationProgress } from "@/components/project-management/group/group-model"
import {
  buildExpertThreadName,
  openThreadTab,
} from "@/components/project-management/group/thread-workspace-tabs"
import {
  approveGlobalPermission,
  controlGlobalMember,
  createGlobalThread,
  listExpertRuntimes,
  pendingPermissions,
  postGlobalThread,
  readGlobalThread,
  type GroupRead,
} from "@/lib/agent/berth-group"
import { GLOBAL_THREADS_TOPIC, useDataReload } from "@/lib/data-watch"
import { toast } from "@/lib/notify"
import { deviceOf } from "@/lib/transport/device"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

/** 插件 `agent.run` 发出的一次委托：专家的一条对话，在项目目录里做。 */
interface AgentRun {
  folderId: number
  plugin: string
  expert: string
  thread: string
  seq: number
  label: string
}

/** 本次打开 Berth 期间插件发出的委托；只给状态条用，权威记录在对话里。 */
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
  const response = await listExpertRuntimes()
  if (!response.ok) throw new Error(response.error.message)
  const ready = response.result.experts
    .filter((entry) => entry.config?.agent)
    .map((entry) => entry.id)
  const stored = storedTarget(folderId)
  return stored && ready.includes(stored) ? stored : (ready[0] ?? null)
}

/**
 * 插件页的 `agent.run`：给默认专家开一条对话，在项目目录里做（后台 ACP，不碰终端），
 * 进度与审批显示在该插件页底部的 {@link AgentRunStrip}。
 */
export function useRunAgent(folderId: number | null, plugin: string) {
  const t = useTranslations("AgentRun")
  return useCallback(
    async (input: { prompt: string; label?: string }) => {
      const text = input.prompt.trim()
      if (!text) throw new Error("prompt is required")
      const cwd = useAppWorkspaceStore
        .getState()
        .allFolders.find((folder) => folder.id === folderId)?.path
      if (folderId == null || !cwd) throw new Error(t("noProject"))
      // 对话跑在本机，目录在另一台设备上的项目做不了。
      if (deviceOf(folderId) !== 0) throw new Error(t("localOnly"))
      const expert = await targetExpert(folderId)
      if (!expert) {
        toast.error(t("noExpert"))
        throw new Error(t("noExpert"))
      }
      const label = input.label?.trim() || text.split("\n")[0].slice(0, 60)
      const thread = buildExpertThreadName(expert)
      const created = await createGlobalThread(thread, label, cwd)
      if (!created.ok) throw new Error(created.error.message)
      const posted = await postGlobalThread(thread, text, { to: expert })
      if (!posted.ok) throw new Error(posted.error.message)
      const seq = posted.result.seq
      useAgentRuns.setState((state) => ({
        runs: [...state.runs, { folderId, plugin, expert, thread, seq, label }],
      }))
      return { seq }
    },
    [folderId, plugin, t]
  )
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
  return run ? <RunStatus key={run.thread} run={run} /> : null
}

function RunStatus({ run }: { run: AgentRun }) {
  const t = useTranslations("AgentRun")
  const { entries } = useGlobalExpertRuntimes()
  const [read, setRead] = useState<GroupRead | null>(null)
  const refresh = useCallback(async () => {
    const response = await readGlobalThread(run.thread)
    if (response.ok) setRead(response.result)
  }, [run.thread])
  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0)
    return () => window.clearTimeout(timer)
  }, [refresh])
  useDataReload(GLOBAL_THREADS_TOPIC, refresh, true)

  const events = read?.events ?? []
  const state =
    delegationProgress(events, read?.delivery ?? {})(run.seq)?.state ?? "queued"
  const working = state === "working" || state === "queued"
  const nameOf = (id: string) =>
    entries.find((entry) => entry.id === id)?.name || id
  const ready = entries.filter((entry) => entry.config?.agent)
  const dismiss = () =>
    useAgentRuns.setState((current) => ({
      runs: current.runs.filter((item) => item !== run),
    }))
  return (
    <div
      data-agent-run={run.seq}
      className="shrink-0 border-t border-border/60 bg-background text-xs"
    >
      {pendingPermissions(events).map((ask) => (
        <Confirmation
          key={ask.seq}
          className="mx-3 mt-1.5"
          toolName={ask.text || nameOf(run.expert)}
          input={ask.input}
          options={ask.options}
          onSelect={async (optionId) => {
            const response = await approveGlobalPermission(
              run.thread,
              ask.seq,
              optionId
            )
            if (!response.ok) toast.error(response.error.message)
            await refresh()
          }}
        />
      ))}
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
          onClick={() => openThreadTab(run.thread, run.label, run.expert)}
        >
          {t("view")}
        </button>
        {working ? (
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() =>
              void controlGlobalMember(run.thread, run.expert, "stop").then(
                refresh
              )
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
            {ready.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {t("sendTo", { name: entry.name || entry.id })}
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
