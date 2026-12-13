"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Plus, RefreshCw, Save, Trash2 } from "lucide-react"
import { getHubSessionKey } from "@/lib/transport"
import {
  evaluateTaskDetailFreshness,
  useSharedTasks,
  type SharedTaskDetail,
  type SharedTaskStage,
} from "@/lib/hub-tasks"
import { useSharedDeviceProjects } from "@/lib/hub-device-projects"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"

const STAGES: SharedTaskStage[] = [
  "idea",
  "planning",
  "active",
  "blocked",
  "review",
  "done",
  "cancelled",
]

/**
 * Hub 共享全局任务视图（列表只读轻量目录，点击单条按需拉取正文，在线乐观锁保存与冲突刷新）。
 */
export function HubSharedTasksView() {
  const t = useTranslations("HubSync")
  const {
    status,
    canWrite,
    headers,
    tasks,
    staleDetailIds,
    acknowledgeDetailRefresh,
    loadDetail,
    createTask,
    updateTask,
    deleteTask,
    refresh,
  } = useSharedTasks()
  const { projects: sharedProjects } = useSharedDeviceProjects()

  const [selected, setSelected] = useState<SharedTaskDetail | null>(null)
  const [creating, setCreating] = useState(false)
  const [title, setTitle] = useState("")
  const [stage, setStage] = useState<SharedTaskStage>("idea")
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [markdown, setMarkdown] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflictRev, setConflictRev] = useState<number | null>(null)

  // R17：覆盖不透明 sessionGeneration，切域 / 同地址换凭据 / 退网 / 撤权时立即清理已打开的旧详情。
  const sessionKey = getHubSessionKey(status)
  const sessionKeyRef = useRef(sessionKey)
  const openReqSeqRef = useRef(0)
  useEffect(() => {
    sessionKeyRef.current = sessionKey
    openReqSeqRef.current += 1
  }, [sessionKey])

  const [lastSessionKey, setLastSessionKey] = useState(sessionKey)
  if (lastSessionKey !== sessionKey) {
    setLastSessionKey(sessionKey)
    if (selected || creating) {
      setSelected(null)
      setCreating(false)
      setConflictRev(null)
      setError(null)
    }
  }

  const openTask = async (id: string) => {
    const reqSeq = ++openReqSeqRef.current
    const reqSession = sessionKeyRef.current
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      const detail = await loadDetail(id)
      // R16/R17：若期间快速切换了目标或发生了切域，丢弃迟到正文响应，绝不覆盖新目标。
      if (
        reqSeq !== openReqSeqRef.current ||
        reqSession !== sessionKeyRef.current
      ) {
        return
      }
      setSelected(detail)
      setCreating(false)
      if (detail) {
        setTitle(detail.summary.title)
        setStage(detail.summary.stage)
        setProjectIds(detail.summary.projectIds)
        setMarkdown(detail.body.markdown)
        acknowledgeDetailRefresh(id)
      }
    } catch (err) {
      if (reqSeq === openReqSeqRef.current) {
        setError(toErrorMessage(err))
      }
    } finally {
      if (reqSeq === openReqSeqRef.current) {
        setBusy(false)
      }
    }
  }

  const startCreate = () => {
    openReqSeqRef.current += 1
    setSelected(null)
    setCreating(true)
    setTitle("")
    setStage("idea")
    setProjectIds([])
    setMarkdown("")
    setError(null)
    setConflictRev(null)
  }

  const toggleProjectId = (projectId: string) => {
    setProjectIds((prev) =>
      prev.includes(projectId)
        ? prev.filter((id) => id !== projectId)
        : [...prev, projectId]
    )
  }

  const handleSave = async () => {
    if (!title.trim()) return
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      if (creating) {
        const res = await createTask({ title, stage, projectIds, markdown })
        if (res.status === "applied") {
          setCreating(false)
          await openTask(res.header.id)
        } else {
          setConflictRev(res.conflict.current_rev)
        }
      } else if (selected) {
        const res = await updateTask({
          id: selected.summary.id,
          baseRev: selected.summary.revision,
          meta: {
            title,
            stage,
            projectIds,
          },
          body: { markdown },
          baseMeta: selected.rawMeta,
          baseBody: selected.rawBody,
        })
        if (res.status === "applied") {
          await openTask(res.header.id)
        } else {
          // 冲突时仅提示并保留用户当前未保存编辑内容。
          setConflictRev(res.conflict.current_rev)
        }
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async () => {
    if (!selected) return
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      const res = await deleteTask({
        id: selected.summary.id,
        baseRev: selected.summary.revision,
      })
      if (res.status === "applied") {
        setSelected(null)
      } else {
        setConflictRev(res.conflict.current_rev)
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const freshness = creating
    ? "fresh"
    : evaluateTaskDetailFreshness(selected, headers, staleDetailIds)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <div className="flex items-center gap-2 text-xs">
          {status && !status.online ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {t("offline")} · {t("readonly")}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!canWrite || busy}
            onClick={startCreate}
            className="inline-flex h-7 items-center gap-1 rounded border border-border bg-background px-2 text-xs text-foreground hover:bg-accent disabled:opacity-40"
          >
            <Plus className="h-3 w-3" />
            {t("create")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              void refresh()
                .catch((err) => setError(toErrorMessage(err)))
                .finally(() => setBusy(false))
            }}
            aria-label={t("refresh")}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="mx-3 mt-2 rounded border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[260px_1fr]">
        <ul className="min-h-0 divide-y divide-border/50 overflow-auto border-r border-border/50">
          {tasks.map((task) => {
            const active = selected?.summary.id === task.id && !creating
            return (
              <li key={task.id}>
                <button
                  type="button"
                  onClick={() => void openTask(task.id)}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-accent/60",
                    active && "bg-accent text-foreground"
                  )}
                >
                  <span className="truncate font-medium text-foreground">
                    {task.title}
                  </span>
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {t(`stages.${task.stage}`)}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>

        {creating || selected ? (
          <div className="flex min-h-0 flex-col gap-2 overflow-auto p-3">
            {conflictRev !== null || freshness !== "fresh" ? (
              <div className="flex items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-foreground">
                <span>
                  {conflictRev !== null
                    ? t("conflict", { rev: conflictRev })
                    : freshness === "deleted"
                      ? t("deletedRemotely")
                      : t("stale")}
                </span>
                {selected && freshness !== "deleted" ? (
                  <button
                    type="button"
                    onClick={() => void openTask(selected.summary.id)}
                    className="rounded border border-border bg-background px-2 py-0.5 text-xs hover:bg-accent"
                  >
                    {t("reload")}
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("titlePlaceholder")}
                disabled={!canWrite || busy}
                className="h-8 min-w-0 flex-1 rounded border border-border bg-background px-2.5 text-xs text-foreground disabled:opacity-60"
              />
              <select
                value={stage}
                aria-label={t("workStage")}
                title={t("workStage")}
                onChange={(e) => setStage(e.target.value as SharedTaskStage)}
                disabled={!canWrite || busy}
                className="h-8 rounded border border-border bg-background px-2 text-xs text-foreground disabled:opacity-60"
              >
                {STAGES.map((s) => (
                  <option key={s} value={s}>
                    {t("workStage")}: {t(`stages.${s}`)}
                  </option>
                ))}
              </select>
            </div>

            {sharedProjects.length > 0 ? (
              <div
                aria-label={t("projects")}
                className="flex flex-wrap items-center gap-1"
              >
                {sharedProjects.map((project) => {
                  const bound = projectIds.includes(project.id)
                  return (
                    <button
                      key={project.id}
                      type="button"
                      disabled={!canWrite || busy}
                      onClick={() => toggleProjectId(project.id)}
                      className={cn(
                        "rounded border px-2 py-0.5 text-[11px] disabled:opacity-50",
                        bound
                          ? "border-primary/60 bg-primary/10 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {project.name} · {project.deviceName}
                    </button>
                  )
                })}
              </div>
            ) : null}

            <textarea
              value={markdown}
              onChange={(e) => setMarkdown(e.target.value)}
              placeholder={t("markdownPlaceholder")}
              disabled={!canWrite || busy}
              className="min-h-[200px] flex-1 resize-none rounded border border-border bg-background p-2.5 font-mono text-xs text-foreground disabled:opacity-60"
            />

            <div className="flex items-center justify-between gap-2">
              {selected && !creating ? (
                <button
                  type="button"
                  disabled={!canWrite || busy}
                  onClick={() => void handleDelete()}
                  className="inline-flex h-7 items-center gap-1 rounded px-2 text-xs text-destructive hover:bg-accent disabled:opacity-40"
                >
                  <Trash2 className="h-3 w-3" />
                  {t("delete")}
                </button>
              ) : (
                <span />
              )}
              <button
                type="button"
                disabled={!canWrite || busy || !title.trim()}
                onClick={() => void handleSave()}
                className="inline-flex h-7 items-center gap-1 rounded border border-border bg-primary px-2.5 text-xs text-primary-foreground disabled:opacity-40"
              >
                <Save className="h-3 w-3" />
                {t("save")}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
