"use client"

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { FileCog, RefreshCw } from "lucide-react"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
  SidebarHeaderTabs,
} from "@/components/layout/sidebar/sidebar-header"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import type { AgentType } from "@/lib/types"
import { listBerthTasks, type BerthTaskList } from "@/lib/agent/berth-tasks"
import { spaceTopic, useDataReload } from "@/lib/data-watch"
import type { RuntimeBridgeError } from "@/lib/runtime-bridge"
import { cn } from "@/lib/utils"
import { BerthTasksPanel } from "./berth-tasks-panel"
import { TodayList } from "./today-list"

interface BerthTasksConsoleProps {
  folderId: number
  selectedAgent?: AgentType
  className?: string
  /** Launch section is selected and the project surface is visible. */
  surfaceActive?: boolean
}

/** 侧栏「待办」的页签；记住上次停在哪页。 */
type TodoTab = "today" | "items" | "archive"
const TAB_KEY = "berth.todo.tab"

function initialTab(): TodoTab {
  const saved =
    typeof localStorage === "undefined" ? null : localStorage.getItem(TAB_KEY)
  return saved === "items" || saved === "archive" ? saved : "today"
}

type LoadState =
  | { status: "idle" | "loading" }
  | {
      status: "ready"
      tasks: BerthTaskList
    }
  | { status: "error"; error: RuntimeBridgeError }

/**
 * 侧栏「待办」：今天（打卡与提醒，个人、不分项目）、事项（本项目从想法到执行）、已归档。
 * 顶栏右侧打开事项模板（Agent 写计划和总结时读它，任务页按它的小节显示）。
 */
export function BerthTasksConsole({
  folderId,
  className,
  surfaceActive = true,
}: BerthTasksConsoleProps) {
  const t = useTranslations("BerthTasks")
  const workspace = useWorkspaceRuntimeActions()
  const [state, setState] = useState<LoadState>({ status: "idle" })
  const [tab, setTab] = useState<TodoTab>(initialTab)
  const load = useCallback(
    async (showLoading = true) => {
      if (showLoading) setState({ status: "loading" })
      const tasks = await listBerthTasks(folderId)
      if (!tasks.ok) {
        setState({ status: "error", error: tasks.error })
        return
      }
      setState({
        status: "ready",
        tasks: tasks.result,
      })
    },
    [folderId]
  )

  useEffect(() => {
    if (!surfaceActive || tab === "today") return
    const timeout = window.setTimeout(() => void load(false), 0)
    return () => window.clearTimeout(timeout)
  }, [load, surfaceActive, tab])

  const refresh = useCallback(() => load(false), [load])
  useDataReload(spaceTopic(folderId), refresh, surfaceActive && tab !== "today")

  const changeTab = (next: TodoTab) => {
    setTab(next)
    localStorage.setItem(TAB_KEY, next)
  }
  const template = state.status === "ready" ? state.tasks.template : undefined
  const archivedCount =
    state.status === "ready"
      ? state.tasks.tasks.filter((task) => task.archived).length
      : 0

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col border-t border-border/60 bg-muted/20",
        className
      )}
    >
      <SidebarHeaderTabs<TodoTab>
        tabs={[
          { id: "today", label: t("todo.today") },
          { id: "items", label: t("todo.items") },
          {
            id: "archive",
            label: archivedCount
              ? `${t("todo.archive")} ${archivedCount}`
              : t("todo.archive"),
          },
        ]}
        value={tab}
        onChange={changeTab}
      />
      {tab !== "today" && (
        <SidebarHeaderActions>
          {template ? (
            <SidebarHeaderButton
              icon={FileCog}
              label={t("todo.template")}
              onClick={() => workspace.openFilePreview(template)}
            />
          ) : null}
          <SidebarHeaderButton
            icon={RefreshCw}
            label={t("refresh")}
            onClick={() => void load()}
            disabled={state.status === "loading"}
          />
        </SidebarHeaderActions>
      )}
      <div className="min-h-0 flex-1 space-y-4 overflow-auto px-2 py-3">
        {tab === "today" ? (
          <TodayList folderId={folderId} active={surfaceActive} />
        ) : (
          <>
            {state.status === "loading" || state.status === "idle" ? (
              <p className="text-sm text-muted-foreground">{t("loading")}</p>
            ) : null}

            {state.status === "error" ? (
              <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
                <p className="font-medium text-destructive">
                  {t("errorTitle")}
                </p>
                <p className="break-all font-mono text-xs">
                  {state.error.message}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("agentBootstrapHint")}
                </p>
              </div>
            ) : null}

            {state.status === "ready" ? (
              <BerthTasksPanel
                folderId={folderId}
                data={state.tasks}
                active={surfaceActive}
                archive={tab === "archive"}
                onChanged={() => load(false)}
              />
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}

export { BerthTasksConsole as BerthTasks }
