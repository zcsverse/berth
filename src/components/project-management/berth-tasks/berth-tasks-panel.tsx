"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Plus } from "lucide-react"
import {
  createTask,
  type BerthTaskList,
  type BerthTaskSummary,
  listBerthTaskViews,
  type BerthTaskView,
} from "@/lib/agent/berth-tasks"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { spaceTopic, useDataReload } from "@/lib/data-watch"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { TaskGlyph } from "./task-glyph"
import { planReady, stepProgress, taskRunState } from "./task-state"

interface BerthTasksPanelProps {
  folderId: number
  data: BerthTaskList
  /** 侧栏打开且停在这一页；否则不跟着推送重读（视图要跑 git log，不在看就不算）。 */
  active?: boolean
  /** 「已归档」页；否则是「事项」页。 */
  archive?: boolean
  /** 新建了事项：列表重新读。 */
  onChanged?: () => unknown
}

/**
 * 侧栏「待办」的事项页与已归档页。一件事一个任务文件，从想法走到完成：
 * 事项页按 进行中 / 规划中 / 想法 分组，在「想法」组标题上点 + 就地记一条；每行只有状态图标、标题和一个标记。
 * 列哪些任务由后端按主项目记录决定（worktree 只列分到它的群的任务），派生视图只补进度。
 */
export function BerthTasksPanel({
  folderId,
  data,
  active = true,
  archive = false,
  onChanged,
}: BerthTasksPanelProps) {
  const t = useTranslations("BerthTasks.tasks")
  const workspace = useWorkspaceRuntimeActions()
  const [views, setViews] = useState<Map<string, BerthTaskView>>(new Map())
  const [viewError, setViewError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

  const load = useCallback(
    () =>
      listBerthTaskViews(folderId)
        .then((response) => {
          if (!response.ok) return setViewError(response.error.message)
          setViewError(null)
          setViews(
            new Map(
              response.result.tasks.map((view) => [view.taskDirName, view])
            )
          )
        })
        .catch((error) => setViewError(toErrorMessage(error))),
    [folderId]
  )

  useEffect(() => {
    void load()
  }, [load])

  // 任务文件变了（GUI、CLI、Agent）才重读；进度里来自 git 的部分在切回窗口时补
  useDataReload(spaceTopic(folderId), load, active)

  /** 中间工作区当前打开的本项目任务：高亮它那一行。 */
  const activeTask = useWorkspaceFileStore((state) => {
    const tab = state.fileTabs.find((item) => item.id === state.activeFileTabId)
    return tab?.kind === "task" && tab.folderId === folderId
      ? tab.taskDirName
      : null
  })

  /** 详情在中间工作区的任务 tab 里看。 */
  const openTask = (task: { id: string; title: string }) =>
    workspace.openTaskTab({
      folderId,
      taskDirName: task.id,
      title: task.title,
    })

  /** 记一条想法：第一行当标题，全文是「我的想法」第 1 版。 */
  const addIdea = async (text: string) => {
    const words = text.trim()
    if (!words) return
    const title = words.split("\n")[0].trim().slice(0, 60)
    const response = await createTask(folderId, { title, idea: words })
    if (!response.ok) return void toast.error(response.error.message)
    await onChanged?.()
    openTask({ id: response.result.taskDirName, title })
  }

  const stateOf = (task: BerthTaskSummary) =>
    taskRunState(task, views.get(task.id))
  const closed = (task: BerthTaskSummary) =>
    task.archived || stateOf(task) === "completed"
  const open = data.tasks.filter((task) => !closed(task))
  const running = open.filter((task) => stateOf(task) === "running")
  const planning = open.filter((task) => stateOf(task) === "planning")
  const ideas = open.filter((task) => stateOf(task) === "idea")
  const archived = data.tasks.filter(closed)

  /** 每行右侧只有一个标记：进度、计划状态或结局。 */
  const metaOf = (task: BerthTaskSummary) => {
    const state = stateOf(task)
    const view = views.get(task.id)
    if (state === "running") {
      const progress = view ? stepProgress(view) : null
      return progress ? (
        <span className="font-mono tabular-nums">
          {progress.done}/{progress.total}
        </span>
      ) : null
    }
    if (state === "planning") {
      return view && planReady(view) ? (
        <span className="text-primary">{t("awaitingPlan")}</span>
      ) : (
        <span>{t("writingPlan")}</span>
      )
    }
    if (state === "completed") {
      return view?.abandoned ? t("abandoned") : t("runState.completed")
    }
    return null
  }

  const renderRows = (tasks: BerthTaskSummary[]) => (
    <ul className="space-y-px">
      {tasks.map((task) => {
        const state = stateOf(task)
        const view = views.get(task.id)
        const abandoned = state === "completed" && Boolean(view?.abandoned)
        const current = task.id === activeTask
        return (
          <li key={`${task.archived ? "archive" : "active"}:${task.id}`}>
            <button
              type="button"
              data-task-state={state}
              data-abandoned={abandoned || undefined}
              aria-current={current ? "page" : undefined}
              className={cn(
                "flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-accent/60",
                current && "bg-accent hover:bg-accent"
              )}
              title={task.id}
              onClick={() => openTask(task)}
            >
              <TaskGlyph
                state={state}
                abandoned={abandoned}
                progress={view ? stepProgress(view) : null}
              />
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-xs",
                  current
                    ? "font-medium text-foreground"
                    : "text-foreground/90",
                  state === "completed" && "text-muted-foreground",
                  abandoned && "line-through"
                )}
              >
                {task.title}
              </span>
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {metaOf(task)}
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )

  const heading =
    "group/heading flex items-center gap-1.5 px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground"
  const count = (tasks: BerthTaskSummary[]) => (
    <span className="rounded-full bg-muted px-1.5 font-mono text-[10px] tabular-nums">
      {tasks.length}
    </span>
  )

  return (
    <section className="space-y-3 text-sm">
      {data.truncated ? (
        <p className="px-2 text-xs text-muted-foreground">{t("truncated")}</p>
      ) : null}
      {data.diagnostics.length > 0 ? (
        <details className="px-2 text-xs">
          <summary className="cursor-pointer text-destructive">
            {t("unreadable", { count: data.diagnostics.length })}
          </summary>
          {data.diagnostics.map((diagnostic) => (
            <p
              key={diagnostic.entry}
              className="mt-1 break-all text-muted-foreground"
            >
              {diagnostic.entry}: {diagnostic.message}
            </p>
          ))}
        </details>
      ) : null}
      {viewError ? (
        <p className="px-2 text-xs text-muted-foreground">{viewError}</p>
      ) : null}

      {archive ? (
        archived.length ? (
          renderRows(archived)
        ) : (
          <p className="px-2 text-muted-foreground">{t("archiveEmpty")}</p>
        )
      ) : (
        <>
          {running.length ? (
            <section className="space-y-1">
              <h3 className={heading}>
                {t("runningTitle")}
                {count(running)}
              </h3>
              {renderRows(running)}
            </section>
          ) : null}
          {planning.length ? (
            <section className="space-y-1">
              <h3 className={heading}>
                {t("planningTitle")}
                {count(planning)}
              </h3>
              {renderRows(planning)}
            </section>
          ) : null}
          <section className="space-y-1">
            <h3 className={heading}>
              {t("ideasTitle")}
              {count(ideas)}
              <button
                type="button"
                className="ml-auto rounded p-0.5 opacity-0 hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/heading:opacity-100"
                aria-label={t("newIdea")}
                title={t("newIdea")}
                onClick={() => setAdding(true)}
              >
                <Plus aria-hidden="true" className="size-3.5" />
              </button>
            </h3>
            {adding ? (
              <IdeaInput
                placeholder={t("ideaPlaceholder")}
                onDone={(text) => {
                  setAdding(false)
                  if (text) void addIdea(text)
                }}
              />
            ) : null}
            {ideas.length ? (
              renderRows(ideas)
            ) : !adding ? (
              <button
                type="button"
                className="w-full rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-accent/60"
                onClick={() => setAdding(true)}
              >
                {t("ideasEmpty")}
              </button>
            ) : null}
          </section>
        </>
      )}
    </section>
  )
}

/** 就地记一条：回车保存，Esc 或失焦放弃（失焦时有字也保存，免得白写）。 */
function IdeaInput({
  placeholder,
  onDone,
}: {
  placeholder: string
  onDone: (text: string | null) => void
}) {
  const [text, setText] = useState("")
  // 回车后输入框卸载还会再触发一次失焦：只交一次。
  const settled = useRef(false)
  const finish = (value: string | null) => {
    if (settled.current) return
    settled.current = true
    onDone(value)
  }
  return (
    <input
      autoFocus
      value={text}
      placeholder={placeholder}
      aria-label={placeholder}
      className="h-8 w-full rounded-md border border-primary/60 bg-background px-2 text-xs outline-none placeholder:text-muted-foreground"
      onChange={(event) => setText(event.target.value)}
      onBlur={() => finish(text.trim() || null)}
      onKeyDown={(event) => {
        if (event.key === "Escape") finish(null)
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault()
          finish(text.trim() || null)
        }
      }}
    />
  )
}
