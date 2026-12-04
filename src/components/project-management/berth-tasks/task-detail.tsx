"use client"

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { Lightbulb } from "lucide-react"
import { MessageResponse } from "@/components/ai-elements/message"
import { Button } from "@/components/ui/button"
import {
  changeTaskState,
  createTask,
  getTaskView,
  type BerthTaskView,
} from "@/lib/agent/berth-tasks"
import { FileViewerToolbar } from "@/components/files/file-viewer-runtime"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { spaceTopic, useDataReload } from "@/lib/data-watch"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import type { TaskWorkspaceTab } from "@/lib/files/file-workspace-tab"
import {
  isFileTask,
  keyedLines,
  planReady,
  sectionOf,
  sectionsOf,
  stepProgress,
} from "./task-state"
import { TaskBodyEditor } from "./task-body-editor"
import { TaskIdea } from "./task-idea"
import { TaskSchedule } from "./task-schedule"
import { TaskSessions } from "./task-sessions"
import { TaskSteps } from "./task-steps"
import { TaskToolbar } from "./task-toolbar"

/** 任务页单独排版的小节；模板里其余的小节（目标、不做、约定……）都列在计划区顶部。 */
const OWN_SECTIONS = ["我的想法", "现状", "阶段小结", "记录", "完成总结"]

type Stage = "idea" | "plan" | "run" | "verify" | "done"

/**
 * 任务页：一件事从想法走到完成。从上到下：标题、阶段条、现状（Agent 每次推进覆盖）、
 * 我的想法（用户的，分版本）、计划（模板小节 + 按阶段分组的步骤 + 执行记录）、完成总结、关联会话与定时。
 * 视图由这里轮询并持有，状态与主操作的工具栏（TaskToolbar）经 FileViewerToolbar 放进阅读区工具栏行。
 */
export function TaskDetail({ tab }: { tab: TaskWorkspaceTab }) {
  const t = useTranslations("BerthTasks.page")
  const tRoot = useTranslations("BerthTasks")
  const [view, setView] = useState<BerthTaskView | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 读失败保留上一份视图，只记错误（没有视图时才显示）
  const load = useCallback(
    () =>
      getTaskView(tab.folderId, tab.taskDirName)
        .then((response) => {
          if (response.ok) {
            setView(response.result)
            setError(null)
          } else setError(response.error.message)
        })
        .catch((error) => setError(toErrorMessage(error))),
    [tab.folderId, tab.taskDirName]
  )
  const [focusVersion, setFocusVersion] = useState<number | null>(null)
  const [editingBody, setEditingBody] = useState(false)

  useEffect(() => {
    void load()
  }, [load])
  useDataReload(spaceTopic(tab.folderId), load)

  if (!view) {
    return (
      <p
        className={
          error
            ? "p-6 text-sm text-destructive"
            : "p-6 text-sm text-muted-foreground"
        }
      >
        {error ?? tRoot("loading")}
      </p>
    )
  }

  const fileTask = isFileTask(view)
  const reload = load
  const now = keyedLines(sectionOf(view.prdText, "现状"))
  const specs = sectionsOf(view.prdText).filter(
    (section) => !OWN_SECTIONS.includes(section.heading) && section.content
  )
  const notes = keyedLines(sectionOf(view.prdText, "记录"))
  // 在哪做：分到 worktree 群组的显示它的目录名，否则在主目录；改分配在顶栏「…」里
  const where =
    view.group && view.group !== "main"
      ? (view.worktree?.split(/[\\/]/).filter(Boolean).pop() ?? view.group)
      : t("whereMain")

  return (
    <div className="h-full min-h-0 overflow-y-auto bg-background ws-transparent-bg text-sm">
      <FileViewerToolbar>
        <TaskToolbar
          folderId={tab.folderId}
          task={tab.taskDirName}
          view={view}
          onChanged={load}
        />
      </FileViewerToolbar>
      <div className="mx-auto max-w-3xl px-8 pb-16 pt-6">
        <h1 className="text-xl font-semibold leading-snug">{view.title}</h1>
        <Stages view={view} />

        {now.length ? (
          <section className="mt-5 rounded-lg border border-chart-5/25 bg-chart-5/5 px-4 py-2.5">
            {now.map((item) => (
              <div
                key={item.key}
                className="grid grid-cols-[4rem_1fr] gap-3 py-0.5 text-[13px]"
              >
                <span
                  className={cn(
                    "pt-px text-xs text-muted-foreground",
                    item.key === "需要你" && "font-semibold text-primary"
                  )}
                >
                  {item.key || t("now")}
                </span>
                <span className="whitespace-pre-wrap">{item.value}</span>
              </div>
            ))}
          </section>
        ) : null}

        {fileTask ? (
          <div className="mt-7">
            <TaskIdea
              folderId={tab.folderId}
              view={view}
              editable={!view.archived}
              focusVersion={focusVersion}
              onFocusVersion={setFocusVersion}
              onSaved={reload}
            />
          </div>
        ) : null}

        <section className="mt-8">
          <div className="mb-2 flex items-center gap-2.5 text-xs">
            <h2 className="text-[13px] font-semibold text-chart-5">
              {t("plan")}
            </h2>
            {view.state === "idea" ? (
              <span className="text-muted-foreground">{t("noPlan")}</span>
            ) : null}
            {fileTask ? (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto h-7 px-2 text-xs"
                onClick={() => setEditingBody(!editingBody)}
              >
                {editingBody ? t("closeBody") : t("editBody")}
              </Button>
            ) : null}
          </div>

          {editingBody && fileTask ? (
            <div className="mb-4 flex h-[28rem] flex-col overflow-hidden rounded-md border">
              <TaskBodyEditor
                folderId={tab.folderId}
                task={view.taskDirName}
                path={view.prd}
                body={view.prdText}
              />
            </div>
          ) : null}

          {fileTask && (specs.length || view.state !== "idea") ? (
            <dl className="mb-3 grid grid-cols-[3.5rem_1fr] gap-x-3 gap-y-1.5 text-[13px]">
              {view.state !== "idea" ? (
                <>
                  <dt className="pt-0.5 text-xs text-muted-foreground">
                    {t("where")}
                  </dt>
                  <dd className="min-w-0" title={t("whereHint")}>
                    {where}
                  </dd>
                </>
              ) : null}
              {specs.map((section) => (
                <div key={section.heading} className="contents">
                  <dt className="pt-0.5 text-xs text-muted-foreground">
                    {section.heading}
                  </dt>
                  <dd
                    className={cn(
                      "min-w-0 [&_p]:my-0 [&_ul]:my-0",
                      section.content.includes("待补充") &&
                        "text-muted-foreground"
                    )}
                  >
                    <MessageResponse>{section.content}</MessageResponse>
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}

          {!fileTask ? (
            view.prdText ? (
              <div className="mb-4">
                <MessageResponse>{view.prdText}</MessageResponse>
              </div>
            ) : (
              <p className="mb-4 text-muted-foreground">
                {tRoot("group.noPrd")}
              </p>
            )
          ) : null}

          {view.state === "idea" && !view.steps.length ? (
            <IdeaExits folderId={tab.folderId} view={view} onChanged={reload} />
          ) : (
            <TaskSteps
              folderId={tab.folderId}
              view={view}
              editable={fileTask && !view.archived}
              focusVersion={focusVersion}
              onSaved={reload}
            />
          )}

          {notes.length ? (
            <details className="mt-4 text-xs">
              <summary className="cursor-pointer font-semibold text-muted-foreground">
                {t("notes", { count: notes.length })}
              </summary>
              <ul className="mt-1.5 space-y-1 text-muted-foreground">
                {notes.map((note, index) => (
                  <li key={index}>
                    {note.key ? `${note.key}：` : ""}
                    {note.value}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>

        <Summary folderId={tab.folderId} view={view} />

        <div className="mt-8 space-y-3">
          <TaskSchedule folderId={tab.folderId} task={view.taskDirName} />
          <TaskSessions folderId={tab.folderId} view={view} />
        </div>
      </div>
    </div>
  )
}

/** 想法 → 计划 → 执行 → 验证 → 完成：当前在哪一步，每步下面一个数字。 */
function Stages({ view }: { view: BerthTaskView }) {
  const t = useTranslations("BerthTasks.page.stages")
  const progress = stepProgress(view)
  const versions = view.ideaHistory?.length ?? 0
  const current: Stage =
    view.state === "idea"
      ? "idea"
      : view.state === "planning"
        ? "plan"
        : view.state === "completed"
          ? "done"
          : progress && progress.done >= progress.total
            ? "verify"
            : "run"
  const order: Stage[] = ["idea", "plan", "run", "verify", "done"]
  const at = order.indexOf(current)
  const note: Record<Stage, string> = {
    idea: versions ? `v${versions}` : "",
    plan:
      view.state === "idea"
        ? ""
        : view.state === "planning"
          ? planReady(view)
            ? t("awaiting")
            : t("writing")
          : t("confirmed"),
    run: progress ? `${progress.done}/${progress.total}` : "",
    verify: progress
      ? t("verified", { count: progress.confirmed, total: progress.total })
      : "",
    done: view.abandoned ? t("abandoned") : "",
  }
  return (
    <ol className="mt-4 flex">
      {order.map((stage, index) => {
        const past = index < at || (current === "done" && index === at)
        const now = index === at && current !== "done"
        return (
          <li
            key={stage}
            className={cn(
              "relative flex-1 pt-4 text-xs text-muted-foreground",
              (past || now) && "text-foreground",
              now && "font-semibold"
            )}
          >
            <span
              className={cn(
                "absolute left-0 right-0 top-[5px] h-0.5 bg-border",
                past && "bg-chart-2",
                now && "bg-gradient-to-r from-chart-5 from-30% to-border to-30%"
              )}
            />
            <span
              className={cn(
                "absolute left-0 top-px size-2.5 rounded-full border-2 border-border bg-background",
                past && "border-chart-2 bg-chart-2",
                now && "border-chart-5 bg-chart-5 ring-4 ring-chart-5/20"
              )}
            />
            {t(stage)}
            <small className="block font-normal text-muted-foreground">
              {note[stage]}
            </small>
          </li>
        )
      })}
    </ol>
  )
}

/** 还只是想法：让 Agent 按当前版本写计划，或一次做完，或放下。 */
function IdeaExits({
  folderId,
  view,
  onChanged,
}: {
  folderId: number
  view: BerthTaskView
  onChanged: () => unknown
}) {
  const t = useTranslations("BerthTasks.page")
  const tRoot = useTranslations("BerthTasks")
  const { send } = useSendToAgent()
  const version = view.ideaHistory?.length ?? 1
  const drop = async () => {
    const response = await changeTaskState(folderId, view.taskDirName, "cancel")
    if (!response.ok) return void toast.error(response.error.message)
    await onChanged()
  }
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed px-4 py-3.5 text-[13px] text-muted-foreground">
      <Lightbulb aria-hidden="true" className="size-4 shrink-0 text-chart-3" />
      <span className="min-w-0 flex-1">{t("ideaHint")}</span>
      <Button
        size="sm"
        className="h-7 px-2.5 text-xs"
        onClick={() =>
          void send(tRoot("lifecycle.planPrompt", { task: view.taskDirName }))
        }
      >
        {t("writePlan", { v: version })}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="h-7 px-2 text-xs"
        onClick={() => void send(t("doNowPrompt", { task: view.taskDirName }))}
      >
        {t("doNow")}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="h-7 px-2 text-xs"
        onClick={() => void drop()}
      >
        {t("drop")}
      </Button>
    </div>
  )
}

/** 完成总结：Agent 归档前写，用户可在「编辑全文」里改；遗留的事一键变成新想法。 */
function Summary({
  folderId,
  view,
}: {
  folderId: number
  view: BerthTaskView
}) {
  const t = useTranslations("BerthTasks.page")
  const workspace = useWorkspaceRuntimeActions()
  const [created, setCreated] = useState<string[]>([])
  const items = keyedLines(sectionOf(view.prdText, "完成总结"))
  if (!items.length) return null
  const toIdea = async (text: string) => {
    const response = await createTask(folderId, {
      title: text.slice(0, 60),
      idea: text,
    })
    if (!response.ok) return void toast.error(response.error.message)
    setCreated([...created, text])
    workspace.openTaskTab({
      folderId,
      taskDirName: response.result.taskDirName,
      title: text.slice(0, 60),
    })
  }
  return (
    <section className="mt-8">
      <h2 className="mb-2 text-[13px] font-semibold text-chart-2">
        {t("summary")}
      </h2>
      <div className="space-y-2 rounded-lg border border-chart-2/30 bg-chart-2/5 px-4 py-3 text-[13.5px]">
        {items.map((item, index) => (
          <div
            key={index}
            className="grid grid-cols-[4.5rem_1fr] items-start gap-3"
          >
            <span className="pt-0.5 text-xs text-muted-foreground">
              {item.key}
            </span>
            <div className="flex min-w-0 items-start gap-2">
              <span className="min-w-0 flex-1 whitespace-pre-wrap">
                {item.value}
              </span>
              {item.key === "遗留" ? (
                created.includes(item.value) ? (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t("ideaCreated")}
                  </span>
                ) : (
                  <Button
                    size="sm"
                    className="h-6 shrink-0 px-2 text-[11px]"
                    onClick={() => void toIdea(item.value)}
                  >
                    {t("toIdea")}
                  </Button>
                )
              ) : null}
              {item.key === "学到" ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t("toInbox")}
                </span>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
