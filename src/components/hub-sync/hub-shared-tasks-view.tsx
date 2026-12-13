"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronDown, ChevronRight, Plus, RefreshCw } from "lucide-react"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
} from "@/components/layout/sidebar/sidebar-header"
import { buildHubTaskTabId } from "@/lib/files/file-workspace-tab"
import { getHubSessionKey } from "@/lib/transport"
import {
  useSharedTasks,
  type SharedTaskStage,
  type SharedTaskSummary,
} from "@/lib/hub-tasks"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { cn } from "@/lib/utils"
import { HUB_STAGE_DOT, HUB_TASK_STAGES } from "./hub-shared-task-viewer"
import { closeAllHubWorkspaceTabs, openHubTaskTab } from "./hub-workspace-tabs"

const DEFAULT_COLLAPSED: ReadonlySet<SharedTaskStage> = new Set([
  "done",
  "cancelled",
])

/**
 * Hub 共享全局任务侧栏视图：
 * - 顶栏经 SidebarHeaderActions 提供新建与刷新；
 * - 列表按工作阶段分组折叠（已完成/已取消默认折叠，空分组不显示）；
 * - 单击任务在主阅读区打开详情 Tab（默认预览态）。
 */
export function HubSharedTasksView() {
  const t = useTranslations("HubSync")
  const { status, canWrite, tasks, staleDetailIds, refresh } = useSharedTasks()
  const activeFileTabId = useWorkspaceFileStore((s) => s.activeFileTabId)
  const [collapsedStages, setCollapsedStages] =
    useState<ReadonlySet<SharedTaskStage>>(DEFAULT_COLLAPSED)

  // R17：切域 / 同地址换凭据 / 退网 / 撤权时立即清理已打开的共享任务 Tab。
  const sessionKey = getHubSessionKey(status)
  const sessionKeyRef = useRef(sessionKey)
  useEffect(() => {
    if (sessionKeyRef.current !== sessionKey) {
      sessionKeyRef.current = sessionKey
      closeAllHubWorkspaceTabs()
    }
  }, [sessionKey])

  const grouped = useMemo(() => {
    const byStage = new Map<SharedTaskStage, SharedTaskSummary[]>()
    for (const task of tasks) {
      const list = byStage.get(task.stage) ?? []
      list.push(task)
      byStage.set(task.stage, list)
    }
    return HUB_TASK_STAGES.map((stage) => ({
      stage,
      items: byStage.get(stage) ?? [],
    })).filter((group) => group.items.length > 0)
  }, [tasks])

  const toggleStage = (stage: SharedTaskStage) => {
    setCollapsedStages((prev) => {
      const next = new Set(prev)
      if (next.has(stage)) next.delete(stage)
      else next.add(stage)
      return next
    })
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SidebarHeaderActions>
        {canWrite ? (
          <SidebarHeaderButton
            icon={Plus}
            label={t("newTask")}
            onClick={() => openHubTaskTab(null, t("newTask"))}
          />
        ) : null}
        <SidebarHeaderButton
          icon={RefreshCw}
          label={t("refresh")}
          onClick={() => void refresh()}
        />
      </SidebarHeaderActions>

      {!canWrite ? (
        <div className="shrink-0 border-b border-border/50 px-2.5 py-1 text-[0.6875rem] text-muted-foreground">
          {status?.online ? t("readonly") : t("offline")}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        <div className="flex flex-col gap-1">
          {grouped.map(({ stage, items }) => {
            const collapsed = collapsedStages.has(stage)
            const Chevron = collapsed ? ChevronRight : ChevronDown
            return (
              <section key={stage} aria-label={t(`stages.${stage}`)}>
                <button
                  type="button"
                  onClick={() => toggleStage(stage)}
                  aria-expanded={!collapsed}
                  className="flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground"
                >
                  <Chevron className="size-3.5 shrink-0" />
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      HUB_STAGE_DOT[stage]
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {t(`stages.${stage}`)}
                  </span>
                  <span className="shrink-0 text-[0.6875rem] tabular-nums opacity-70">
                    {items.length}
                  </span>
                </button>
                {collapsed ? null : (
                  <div className="flex flex-col gap-0.5">
                    {items.map((task) => {
                      const tabId = buildHubTaskTabId(task.id)
                      const active = activeFileTabId === tabId
                      const stale = staleDetailIds[task.id] !== undefined
                      return (
                        <button
                          key={task.id}
                          type="button"
                          onClick={() => openHubTaskTab(task.id, task.title)}
                          className={cn(
                            "flex h-7 w-full items-center gap-1.5 rounded-md pl-6 pr-2 text-left text-xs transition-colors hover:bg-sidebar-accent/70",
                            active &&
                              "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                          )}
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {task.title}
                          </span>
                          {task.projectIds.length > 0 ? (
                            <span className="shrink-0 rounded bg-muted px-1 py-0.2 text-[0.625rem] tabular-nums text-muted-foreground">
                              {task.projectIds.length}
                            </span>
                          ) : null}
                          {stale ? (
                            <span
                              title={t("stale")}
                              className="size-1.5 shrink-0 rounded-full bg-amber-500"
                            />
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      </div>
    </div>
  )
}
