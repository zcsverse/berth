"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Eye, FolderGit2, Pencil, RefreshCw, Save, Trash2 } from "lucide-react"
import { FileTabButton } from "@/components/files/file-viewer-runtime"
import { MessageResponse } from "@/components/ai-elements/message"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { getHubSessionKey } from "@/lib/transport"
import {
  evaluateTaskDetailFreshness,
  useSharedTasks,
  type SharedTaskDetail,
  type SharedTaskStage,
} from "@/lib/hub-tasks"
import { useSharedDeviceProjects } from "@/lib/hub-device-projects"
import type { HubTaskWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"
import {
  closeAllHubWorkspaceTabs,
  closeHubWorkspaceTab,
  openHubTaskTab,
  updateHubWorkspaceTabTitle,
} from "./hub-workspace-tabs"

/** 阶段视觉顺序与色点，主区详情与侧栏分组共用。 */
export const HUB_TASK_STAGES: SharedTaskStage[] = [
  "active",
  "blocked",
  "review",
  "planning",
  "idea",
  "done",
  "cancelled",
]

export const HUB_STAGE_DOT: Record<SharedTaskStage, string> = {
  active: "bg-sky-500",
  blocked: "bg-rose-500",
  review: "bg-violet-500",
  planning: "bg-amber-500",
  idea: "bg-zinc-400",
  done: "bg-emerald-500",
  cancelled: "bg-zinc-400/60",
}

/**
 * Hub 共享全局任务主阅读区视图：
 * - 打开已有任务默认进入 Markdown 预览态，顶栏一键切换编辑态；
 * - 新建任务默认进入编辑态，保存后自动切到新任务 Tab；
 * - 顶部呈现阶段流转条与关联项目，保留乐观锁冲突检测、离线只读保护与 R17 切域清理。
 */
export function HubSharedTaskViewer({ tab }: { tab: HubTaskWorkspaceTab }) {
  const t = useTranslations("HubSync")
  const isNew = tab.taskId === null
  const {
    status,
    canWrite,
    headers,
    staleDetailIds,
    acknowledgeDetailRefresh,
    loadDetail,
    createTask,
    updateTask,
    deleteTask,
  } = useSharedTasks()
  const { projects: sharedProjects } = useSharedDeviceProjects()

  const [detail, setDetail] = useState<SharedTaskDetail | null>(null)
  const [editing, setEditing] = useState<boolean>(isNew)
  const [title, setTitle] = useState("")
  const [stage, setStage] = useState<SharedTaskStage>("idea")
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [markdown, setMarkdown] = useState("")
  const [loading, setLoading] = useState(!isNew)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflictRev, setConflictRev] = useState<number | null>(null)

  // R17：切域 / 换凭据 / 退网 / 撤权时清理所有已打开的 Hub Tab，防止串域残留。
  const sessionKey = getHubSessionKey(status)
  const sessionKeyRef = useRef(sessionKey)
  const loadSeqRef = useRef(0)
  useEffect(() => {
    if (sessionKeyRef.current !== sessionKey) {
      sessionKeyRef.current = sessionKey
      loadSeqRef.current += 1
      closeAllHubWorkspaceTabs()
    }
  }, [sessionKey])

  const projectById = useMemo(
    () => new Map(sharedProjects.map((p) => [p.id, p])),
    [sharedProjects]
  )

  const syncFormFromDetail = useCallback((next: SharedTaskDetail) => {
    setTitle(next.summary.title)
    setStage(next.summary.stage)
    setProjectIds(next.summary.projectIds)
    setMarkdown(next.body.markdown)
  }, [])

  const fetchTask = useCallback(
    async (taskId: string) => {
      const seq = ++loadSeqRef.current
      const reqSession = sessionKeyRef.current
      setLoading(true)
      setError(null)
      setConflictRev(null)
      try {
        const loaded = await loadDetail(taskId)
        if (
          seq !== loadSeqRef.current ||
          reqSession !== sessionKeyRef.current
        ) {
          return
        }
        setDetail(loaded)
        if (loaded) {
          syncFormFromDetail(loaded)
          acknowledgeDetailRefresh(taskId)
          updateHubWorkspaceTabTitle(tab.id, loaded.summary.title)
        }
      } catch (err) {
        if (seq === loadSeqRef.current) {
          setError(toErrorMessage(err))
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false)
        }
      }
    },
    [acknowledgeDetailRefresh, loadDetail, syncFormFromDetail, tab.id]
  )

  useEffect(() => {
    if (tab.taskId) {
      void fetchTask(tab.taskId)
    }
  }, [fetchTask, tab.taskId])

  const toggleProjectId = (projectId: string) => {
    setProjectIds((prev) =>
      prev.includes(projectId)
        ? prev.filter((id) => id !== projectId)
        : [...prev, projectId]
    )
  }

  const handleSave = useCallback(async () => {
    if (!canWrite || busy || !title.trim()) return
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      if (isNew) {
        const res = await createTask({ title, stage, projectIds, markdown })
        if (res.status === "applied") {
          openHubTaskTab(res.header.id, title.trim())
          closeHubWorkspaceTab(tab.id)
        } else {
          setConflictRev(res.conflict.current_rev)
        }
      } else if (detail) {
        const res = await updateTask({
          id: detail.summary.id,
          baseRev: detail.summary.revision,
          meta: { title, stage, projectIds },
          body: { markdown },
          baseMeta: detail.rawMeta,
          baseBody: detail.rawBody,
        })
        if (res.status === "applied") {
          setEditing(false)
          await fetchTask(res.header.id)
        } else {
          setConflictRev(res.conflict.current_rev)
        }
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }, [
    busy,
    canWrite,
    createTask,
    detail,
    fetchTask,
    isNew,
    markdown,
    projectIds,
    stage,
    tab.id,
    title,
    updateTask,
  ])

  /** 预览态快捷切换阶段：保留原有标题、关联项目和正文直接乐观锁提交。 */
  const handleQuickStageChange = useCallback(
    async (nextStage: SharedTaskStage) => {
      if (!canWrite || busy || !detail || detail.summary.stage === nextStage) {
        return
      }
      setBusy(true)
      setError(null)
      setConflictRev(null)
      try {
        const res = await updateTask({
          id: detail.summary.id,
          baseRev: detail.summary.revision,
          meta: {
            title: detail.summary.title,
            stage: nextStage,
            projectIds: detail.summary.projectIds,
          },
          body: { markdown: detail.body.markdown },
          baseMeta: detail.rawMeta,
          baseBody: detail.rawBody,
        })
        if (res.status === "applied") {
          await fetchTask(res.header.id)
        } else {
          setConflictRev(res.conflict.current_rev)
        }
      } catch (err) {
        setError(toErrorMessage(err))
      } finally {
        setBusy(false)
      }
    },
    [busy, canWrite, detail, fetchTask, updateTask]
  )

  const handleDelete = useCallback(async () => {
    if (!canWrite || busy || !detail) return
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      const res = await deleteTask({
        id: detail.summary.id,
        baseRev: detail.summary.revision,
      })
      if (res.status === "applied") {
        closeHubWorkspaceTab(tab.id)
      } else {
        setConflictRev(res.conflict.current_rev)
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }, [busy, canWrite, deleteTask, detail, tab.id])

  const handleCancelEdit = useCallback(() => {
    if (isNew) {
      closeHubWorkspaceTab(tab.id)
      return
    }
    if (detail) {
      syncFormFromDetail(detail)
    }
    setConflictRev(null)
    setError(null)
    setEditing(false)
  }, [detail, isNew, syncFormFromDetail, tab.id])

  const freshness = detail
    ? evaluateTaskDetailFreshness(detail, headers, staleDetailIds)
    : "fresh"

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {!isNew && canWrite ? (
        <FileTabButton
          icon={editing ? Eye : Pencil}
          label={editing ? t("preview") : t("edit")}
          pressed={editing}
          onClick={() => {
            if (editing && detail) {
              setEditing(false)
            } else {
              setEditing(true)
            }
          }}
        />
      ) : null}
      {!isNew && tab.taskId ? (
        <FileTabButton
          icon={RefreshCw}
          label={t("refresh")}
          onClick={() => void fetchTask(tab.taskId!)}
        />
      ) : null}
      {!isNew && canWrite && detail ? (
        <FileTabButton
          icon={Trash2}
          label={t("delete")}
          onClick={() => void handleDelete()}
        />
      ) : null}

      {(!canWrite || error || conflictRev != null || freshness !== "fresh") && (
        <div className="shrink-0 space-y-1.5 border-b border-border/60 px-6 py-2 text-xs">
          {!canWrite ? (
            <div className="text-muted-foreground">
              {status?.online ? t("readonly") : t("offline")}
            </div>
          ) : null}
          {error ? <div className="text-destructive">{error}</div> : null}
          {conflictRev != null ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-700 dark:text-amber-300">
              <span>{t("conflict", { rev: conflictRev })}</span>
              {detail ? (
                <button
                  type="button"
                  onClick={() => void fetchTask(detail.summary.id)}
                  className="font-medium underline underline-offset-2"
                >
                  {t("reload")}
                </button>
              ) : null}
            </div>
          ) : null}
          {freshness === "deleted" ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-destructive">
              {t("deletedRemotely")}
            </div>
          ) : freshness === "stale" && detail ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-700 dark:text-amber-300">
              <span>{t("stale")}</span>
              <button
                type="button"
                onClick={() => void fetchTask(detail.summary.id)}
                className="font-medium underline underline-offset-2"
              >
                {t("reload")}
              </button>
            </div>
          ) : null}
        </div>
      )}

      {loading && !detail && !isNew ? (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          <RefreshCw className="mr-1.5 size-3.5 animate-spin" />
        </div>
      ) : editing ? (
        <div
          className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-3 overflow-y-auto px-6 py-5"
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "s") {
              event.preventDefault()
              void handleSave()
            }
          }}
        >
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("titlePlaceholder")}
            disabled={!canWrite || busy}
            className="h-10 text-base font-semibold"
          />

          <div className="flex flex-wrap items-center gap-1.5">
            {HUB_TASK_STAGES.map((item) => {
              const selected = stage === item
              return (
                <button
                  key={item}
                  type="button"
                  disabled={!canWrite || busy}
                  onClick={() => setStage(item)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors",
                    selected
                      ? "border-primary bg-primary/10 font-medium text-foreground"
                      : "border-border/60 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  )}
                >
                  <span
                    className={cn("size-1.5 rounded-full", HUB_STAGE_DOT[item])}
                  />
                  {t(`stages.${item}`)}
                </button>
              )
            })}
          </div>

          {sharedProjects.length > 0 ? (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                {t("projects")}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {sharedProjects.map((project) => {
                  const checked = projectIds.includes(project.id)
                  return (
                    <button
                      key={project.id}
                      type="button"
                      disabled={!canWrite || busy}
                      onClick={() => toggleProjectId(project.id)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors",
                        checked
                          ? "border-primary bg-primary/10 font-medium text-foreground"
                          : "border-border/60 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      )}
                    >
                      <FolderGit2 className="size-3 shrink-0" />
                      <span>
                        {project.deviceName} / {project.name}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          <textarea
            value={markdown}
            onChange={(e) => setMarkdown(e.target.value)}
            placeholder={t("markdownPlaceholder")}
            disabled={!canWrite || busy}
            className="min-h-[22rem] flex-1 resize-none rounded-md border border-input bg-background p-3 font-mono text-sm leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
          />

          <div className="flex shrink-0 items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={handleCancelEdit}
            >
              {t("cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canWrite || busy || !title.trim()}
              onClick={() => void handleSave()}
            >
              <Save className="mr-1.5 size-3.5" />
              {t("save")}
            </Button>
          </div>
        </div>
      ) : detail ? (
        <article className="mx-auto min-h-0 w-full max-w-3xl flex-1 overflow-y-auto px-6 py-6">
          <header className="mb-5 space-y-3 border-b border-border/60 pb-4">
            <div className="flex items-start justify-between gap-3">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">
                {detail.summary.title}
              </h1>
              <span className="shrink-0 font-mono text-[0.6875rem] text-muted-foreground/80">
                v{detail.summary.revision}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {HUB_TASK_STAGES.map((item) => {
                const current = detail.summary.stage === item
                return (
                  <button
                    key={item}
                    type="button"
                    disabled={!canWrite || busy || current}
                    onClick={() => void handleQuickStageChange(item)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs transition-colors",
                      current
                        ? "border-primary bg-primary/10 font-medium text-foreground"
                        : canWrite
                          ? "border-border/50 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                          : "border-transparent text-muted-foreground/60"
                    )}
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        HUB_STAGE_DOT[item]
                      )}
                    />
                    {t(`stages.${item}`)}
                  </button>
                )
              })}
            </div>

            {detail.summary.projectIds.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                {detail.summary.projectIds.map((id) => {
                  const project = projectById.get(id)
                  return (
                    <span
                      key={id}
                      className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5"
                    >
                      <FolderGit2 className="size-3 shrink-0" />
                      {project ? `${project.deviceName} / ${project.name}` : id}
                    </span>
                  )
                })}
              </div>
            ) : null}
          </header>

          <div className="prose prose-sm dark:prose-invert max-w-none">
            <MessageResponse>{detail.body.markdown}</MessageResponse>
          </div>
        </article>
      ) : null}
    </div>
  )
}
