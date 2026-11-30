"use client"

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { Archive, Ban, Ellipsis, Play, RotateCcw, Send } from "lucide-react"
import { toast } from "@/lib/notify"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { changeTaskState, type BerthTaskView } from "@/lib/agent/berth-tasks"
import { assignTask, listGroups } from "@/lib/agent/berth-group"
import { cn } from "@/lib/utils"
import { stepProgress, TASK_STATE_COLOR } from "./task-state"

/**
 * 任务 tab 的工具栏（任务页经 FileViewerToolbar 放进阅读区工具栏行）：状态、编号、步骤进度，每个阶段一个主操作：
 * 想法 → 让 Agent 写计划；规划 → 确认计划开工；进行中 → 完成并归档；已完成 → 重开。
 * 在哪个工作区做、放弃收进 ⋯ 菜单。
 */
export function TaskToolbar({
  folderId,
  task,
  view,
  onChanged,
}: {
  folderId: number
  task: string
  view: BerthTaskView
  /** 状态变更成功后让任务页重新读取视图 */
  onChanged: () => Promise<void>
}) {
  const t = useTranslations("BerthTasks.group")
  const tTasks = useTranslations("BerthTasks.tasks")
  const tRoot = useTranslations("BerthTasks")
  const { send } = useSendToAgent()
  const [busy, setBusy] = useState(false)
  /** 项目全部群组（内部键 → worktree 目录），分配任务用。 */
  const [groups, setGroups] = useState<Record<string, string>>({})

  useEffect(() => {
    let cancelled = false
    listGroups(folderId, true)
      .then((response) => {
        if (!cancelled && response.ok) setGroups(response.result.worktrees)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [folderId])

  const state = view.state
  const progress = stepProgress(view)
  const percent = progress
    ? Math.round((progress.done / progress.total) * 100)
    : 0
  const abandoned = state === "completed" && Boolean(view.abandoned)
  const primary =
    state === "idea"
      ? "plan"
      : state === "planning"
        ? "begin"
        : state === "completed"
          ? "reopen"
          : "complete"
  const PrimaryIcon =
    primary === "plan"
      ? Send
      : primary === "begin"
        ? Play
        : primary === "reopen"
          ? RotateCcw
          : Archive
  const groupNames = Object.keys(groups)

  const run = async (
    action: () => Promise<{ ok: boolean; error?: { message: string } }>
  ) => {
    setBusy(true)
    try {
      const response = await action()
      if (!response.ok) {
        toast.error(response.error?.message ?? "")
        return false
      }
      await onChanged()
      return true
    } catch (cause) {
      toast.error(String(cause))
      return false
    } finally {
      setBusy(false)
    }
  }
  const transition = (operation: "begin" | "complete" | "reopen" | "cancel") =>
    run(() => changeTaskState(folderId, task, operation))

  // 写计划、开工都要 Agent 动手：话放进它的输入框（不自动发送），开工同时把状态改成进行中
  const onPrimary = async () => {
    if (primary === "plan")
      return void send(
        tRoot("lifecycle.planPrompt", { task: view.taskDirName })
      )
    if ((await transition(primary)) && primary === "begin")
      void send(tRoot("lifecycle.beginPrompt", { task: view.taskDirName }))
  }

  return (
    <div className="flex h-full min-w-0 items-center gap-3 px-3 text-xs text-muted-foreground">
      <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-foreground">
        <span
          aria-hidden="true"
          className={cn(
            "size-2 rounded-full",
            abandoned ? "bg-muted-foreground/40" : TASK_STATE_COLOR[state]
          )}
        />
        {abandoned ? tTasks("abandoned") : tTasks(`runState.${state}`)}
      </span>
      {progress ? (
        <span className="flex shrink-0 items-center gap-1.5">
          <span className="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
            <span
              className={cn("block h-full", TASK_STATE_COLOR[state])}
              style={{ width: `${percent}%` }}
            />
          </span>
          <span className="tabular-nums">{t("stats.steps", progress)}</span>
        </span>
      ) : null}
      <span className="min-w-0 truncate font-mono">{view.taskDirName}</span>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Button
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 px-2 text-xs"
          disabled={busy}
          onClick={() => void onPrimary()}
        >
          <PrimaryIcon aria-hidden="true" className="size-3.5" />
          {tRoot(`lifecycle.${primary}`)}
        </Button>
        {state !== "completed" ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-1.5"
                aria-label={tTasks("more")}
                disabled={busy}
              >
                <Ellipsis aria-hidden="true" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {groupNames.length > 1 ? (
                <>
                  <DropdownMenuLabel>{tTasks("assignGroup")}</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={view.group}
                    onValueChange={(group) =>
                      void run(() => assignTask(folderId, task, group))
                    }
                  >
                    {groupNames.map((name) => (
                      <DropdownMenuRadioItem key={name} value={name}>
                        {groups[name]
                          .split(/[\\/]/)
                          .filter(Boolean)
                          .slice(-1)[0] ?? name}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator />
                </>
              ) : null}
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => void transition("cancel")}
              >
                <Ban aria-hidden="true" className="size-3.5" />
                {tRoot("lifecycle.cancel")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
    </div>
  )
}
