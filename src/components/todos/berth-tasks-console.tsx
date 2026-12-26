"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertCircle,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  List,
  Loader2,
  Sun,
  X,
} from "lucide-react"
import { SidebarHeaderTabs } from "@/components/layout/sidebar/sidebar-header"
import { PERSONAL_TODOS_TOPIC, useDataReload } from "@/lib/data-watch"
import { buildTodoTabId } from "@/lib/files/file-workspace-tab"
import { toast } from "@/lib/notify"
import {
  addPersonalTodo,
  listPersonalTodos,
  localDay,
  notifyPersonalTodosChanged,
  offsetDay,
  removePersonalTodo,
  subscribePersonalTodosChanged,
  updatePersonalTodo,
  type PersonalTodo,
  type PersonalTodoList,
  type TodoView,
} from "@/lib/todos/personal-todos"
import {
  groupAllTodos,
  groupScheduledTodos,
  isRecurringSchedule,
} from "@/lib/todos/todo-grouping"
import {
  hasTextLibrary,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
} from "@/lib/transport"
import { cn } from "@/lib/utils"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { formatScheduleSummary } from "./todo-editor-tab"
import {
  closeAllTodoTabs,
  closeTodoTab,
  openTodoTab,
} from "./todo-workspace-tabs"

interface BerthTasksConsoleProps {
  className?: string
  /** 侧栏「待办」处于激活可见状态。 */
  surfaceActive?: boolean
}

const VIEW_STORAGE_KEY = "berth.todo.view"

function initialView(): TodoView {
  const saved =
    typeof localStorage === "undefined"
      ? null
      : localStorage.getItem(VIEW_STORAGE_KEY)
  return saved === "scheduled" || saved === "all" ? saved : "today"
}

/**
 * 极简统一待办侧栏：
 * 顶栏三视角（今天 / 计划中 / 全部）+ 顶部常驻一行就地输入框 + 文件列表行。
 * 点击任意条目直接在中间工作区以独立可编辑 Tab 打开，全程零弹窗。
 */
export function BerthTasksConsole({
  className,
  surfaceActive = true,
}: BerthTasksConsoleProps) {
  const t = useTranslations("BerthTasks.todo")
  const [view, setView] = useState<TodoView>(initialView)
  const [data, setData] = useState<PersonalTodoList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draftTitle, setDraftTitle] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [doneExpanded, setDoneExpanded] = useState(false)

  const requestSeq = useRef(0)
  const generationRef = useRef<number | undefined>(undefined)
  const mountedRef = useRef(true)
  const surfaceActiveRef = useRef(surfaceActive)
  const inFlightRef = useRef(false)
  const dirtyRef = useRef(false)
  const scheduledRef = useRef(false)
  const pendingViewRef = useRef<TodoView>(view)

  const activeFileTabId = useWorkspaceFileStore((s) => s.activeFileTabId)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    surfaceActiveRef.current = surfaceActive
  }, [surfaceActive])

  const flushLoad = useCallback(async () => {
    scheduledRef.current = false
    if (
      !mountedRef.current ||
      !surfaceActiveRef.current ||
      inFlightRef.current
    ) {
      return
    }
    inFlightRef.current = true
    try {
      do {
        dirtyRef.current = false
        const targetView = pendingViewRef.current
        const seq = ++requestSeq.current
        try {
          const list = await listPersonalTodos({ view: targetView })
          if (!mountedRef.current || seq !== requestSeq.current) continue
          // 请求在途期间若视角已切换，跳过旧视角渲染直接补拉最新视角
          if (dirtyRef.current && pendingViewRef.current !== targetView) {
            continue
          }
          if (
            generationRef.current !== undefined &&
            generationRef.current !== list.generation
          ) {
            closeAllTodoTabs()
          }
          generationRef.current = list.generation
          setData(list)
          setError(null)
        } catch (cause) {
          if (!mountedRef.current || seq !== requestSeq.current) continue
          setError(String((cause as Error)?.message ?? cause))
        }
      } while (
        mountedRef.current &&
        surfaceActiveRef.current &&
        dirtyRef.current
      )
    } finally {
      inFlightRef.current = false
    }
  }, [])

  // 微任务合并 + in-flight 去重：同一批次多次刷新合并为 1 次，在途期间仅标脏并在结束后补拉 1 次
  const load = useCallback(
    (targetView: TodoView = view) => {
      pendingViewRef.current = targetView
      if (inFlightRef.current) {
        dirtyRef.current = true
        return
      }
      if (scheduledRef.current) return
      scheduledRef.current = true
      queueMicrotask(() => {
        void flushLoad()
      })
    },
    [flushLoad, view]
  )

  useEffect(() => {
    if (!surfaceActive) return
    const subs = [
      subscribeHubSyncChanges((header) => {
        if (header.kind === "todo") void load()
      }),
      subscribeHubSyncCatalogSynced(() => {
        void load()
      }),
      subscribeHubSyncStatus((status) => {
        if (
          !hasTextLibrary(status) ||
          (generationRef.current != null &&
            generationRef.current !== status.sessionGeneration)
        ) {
          closeAllTodoTabs()
          setData(null)
        }
        void load()
      }),
      subscribePersonalTodosChanged(() => {
        void load()
      }),
    ]
    let mounted = true
    void Promise.allSettled(
      subs.filter((s): s is Promise<() => void> => typeof s !== "function")
    ).then(() => {
      if (mounted) void load()
    })
    return () => {
      mounted = false
      for (const sub of subs) {
        if (typeof sub === "function") {
          sub()
        } else {
          void sub.then((stop) => stop()).catch(() => {})
        }
      }
    }
  }, [load, surfaceActive])

  // Agent 经 MCP 或调度器回写后推送刷新
  useDataReload(PERSONAL_TODOS_TOPIC, load, surfaceActive)

  const handleChangeView = (next: TodoView) => {
    setView(next)
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(VIEW_STORAGE_KEY, next)
    }
  }

  const today = data?.today ?? localDay()
  const tomorrow = offsetDay(today, 1)
  const readonly = Boolean(data?.readonly)

  const handleQuickAdd = async () => {
    const title = draftTitle.trim()
    if (!title || readonly || submitting) return
    setSubmitting(true)
    try {
      const due = view === "today" || view === "scheduled" ? today : undefined
      const created = await addPersonalTodo({
        title,
        ...(due ? { due } : {}),
        generation: data?.generation,
      })
      setDraftTitle("")
      notifyPersonalTodosChanged({ type: "changed", id: created.id })
    } catch (cause) {
      toast.error(String((cause as Error)?.message ?? cause))
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggle = async (todo: PersonalTodo) => {
    if (readonly) return
    const nextStatus = todo.status === "done" ? "open" : "done"
    try {
      await updatePersonalTodo({
        id: todo.id,
        status: nextStatus,
        generation: data?.generation,
      })
      notifyPersonalTodosChanged({ type: "changed", id: todo.id })
    } catch (cause) {
      toast.error(String((cause as Error)?.message ?? cause))
    }
  }

  const handleRemove = async (todo: PersonalTodo) => {
    if (readonly) return
    try {
      await removePersonalTodo({
        id: todo.id,
        revision: todo.revision,
        generation: data?.generation,
      })
      closeTodoTab(todo.id)
      notifyPersonalTodosChanged({ type: "removed", id: todo.id })
    } catch (cause) {
      toast.error(String((cause as Error)?.message ?? cause))
    }
  }

  const items = useMemo(() => data?.items ?? [], [data?.items])
  const scheduledGroups = useMemo(
    () => (view === "scheduled" ? groupScheduledTodos(items, today) : null),
    [items, today, view]
  )
  const allGroups = useMemo(
    () => (view === "all" ? groupAllTodos(items) : null),
    [items, view]
  )

  const formatDateGroupLabel = (date: string): string => {
    if (date === today) return t("dueToday")
    if (date === tomorrow) return t("tomorrow")
    return date
  }

  const renderRow = (todo: PersonalTodo) => {
    const isDone = todo.status === "done"
    const isSelected = activeFileTabId === buildTodoTabId(todo.id)
    const overdue = !isDone && todo.due !== null && todo.due < today
    const scheduleText = formatScheduleSummary(todo.schedule, t)
    const runStatus = todo.last_run?.status
    const dueText = todo.due
      ? todo.due === today
        ? t("dueToday")
        : todo.due === tomorrow
          ? t("tomorrow")
          : todo.due.slice(5)
      : null

    return (
      <li
        key={todo.id}
        className={cn(
          "group flex min-h-7 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-accent/60",
          isSelected && "bg-accent text-accent-foreground"
        )}
      >
        <button
          type="button"
          role="checkbox"
          aria-checked={isDone}
          aria-label={todo.title}
          disabled={readonly}
          onClick={() => void handleToggle(todo)}
          className={cn(
            "grid size-3.5 shrink-0 place-items-center rounded-full border-[1.5px] transition-colors",
            isDone
              ? "border-chart-2 bg-chart-2 text-background"
              : "border-muted-foreground/70 hover:border-foreground"
          )}
        >
          {isDone ? (
            <Check aria-hidden="true" className="size-2.5" strokeWidth={4} />
          ) : null}
        </button>

        <button
          type="button"
          onClick={() => openTodoTab(todo.id, todo.title)}
          className={cn(
            "min-w-0 flex-1 truncate text-left",
            isDone && "text-muted-foreground line-through"
          )}
        >
          {todo.title}
        </button>

        {/* 右侧轻量状态与时间标记（悬停时切换为删除按钮） */}
        <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground group-hover:hidden">
          {runStatus === "running" ? (
            <Loader2
              aria-label={t("runRunning")}
              className="size-3 animate-spin text-primary"
            />
          ) : runStatus === "failed" ? (
            <AlertCircle
              aria-label={t("runFailed")}
              className="size-3 text-destructive"
            />
          ) : null}
          {scheduleText ? (
            <span className="inline-flex items-center gap-0.5 tabular-nums">
              <Clock aria-hidden="true" className="size-3" />
              {!isRecurringSchedule(todo.schedule) && dueText
                ? null
                : scheduleText}
            </span>
          ) : null}
          {dueText ? (
            <span className={cn("tabular-nums", overdue && "text-destructive")}>
              {dueText}
            </span>
          ) : null}
        </span>

        {!readonly ? (
          <button
            type="button"
            aria-label={t("remove")}
            title={t("remove")}
            onClick={() => void handleRemove(todo)}
            className="hidden shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-destructive group-hover:inline-flex"
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        ) : null}
      </li>
    )
  }

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
      <SidebarHeaderTabs<TodoView>
        tabs={[
          { id: "today", label: t("today"), icon: Sun },
          { id: "scheduled", label: t("scheduled"), icon: CalendarClock },
          { id: "all", label: t("all"), icon: List },
        ]}
        value={view}
        onChange={handleChangeView}
      />

      {/* 列表顶部常驻一行就地输入框 */}
      {!readonly ? (
        <div className="shrink-0 border-b border-border/50 px-2 py-2">
          <input
            type="text"
            value={draftTitle}
            placeholder={t("quickAddPlaceholder")}
            aria-label={t("quickAddPlaceholder")}
            disabled={submitting}
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void handleQuickAdd()
              }
            }}
            className="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs outline-none placeholder:text-muted-foreground focus:border-primary/70"
          />
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto px-1.5 py-2">
        {error ? (
          <div className="px-2 py-1 text-xs text-destructive">{error}</div>
        ) : null}

        {view === "today" && items.length > 0 ? (
          <ul className="space-y-px">{items.map(renderRow)}</ul>
        ) : null}

        {view === "scheduled" && scheduledGroups ? (
          <div className="space-y-3">
            {scheduledGroups.overdue.length > 0 ? (
              <section className="space-y-0.5">
                <h3 className="px-2 text-[11px] font-medium text-destructive">
                  {t("overdue")}
                </h3>
                <ul className="space-y-px">
                  {scheduledGroups.overdue.map(renderRow)}
                </ul>
              </section>
            ) : null}

            {scheduledGroups.byDate.map((group) => (
              <section key={group.date} className="space-y-0.5">
                <h3 className="px-2 text-[11px] font-medium text-muted-foreground">
                  {formatDateGroupLabel(group.date)}
                </h3>
                <ul className="space-y-px">{group.items.map(renderRow)}</ul>
              </section>
            ))}

            {scheduledGroups.recurring.length > 0 ? (
              <section className="space-y-0.5">
                <h3 className="px-2 text-[11px] font-medium text-muted-foreground">
                  {t("recurring")}
                </h3>
                <ul className="space-y-px">
                  {scheduledGroups.recurring.map(renderRow)}
                </ul>
              </section>
            ) : null}
          </div>
        ) : null}

        {view === "all" && allGroups ? (
          <div className="space-y-3">
            {allGroups.open.length > 0 ? (
              <ul className="space-y-px">{allGroups.open.map(renderRow)}</ul>
            ) : null}

            {allGroups.done.length > 0 ? (
              <section className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => setDoneExpanded((prev) => !prev)}
                  className="flex w-full items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                >
                  {doneExpanded ? (
                    <ChevronDown aria-hidden="true" className="size-3" />
                  ) : (
                    <ChevronRight aria-hidden="true" className="size-3" />
                  )}
                  <span>
                    {t("completed", { count: allGroups.done.length })}
                  </span>
                </button>
                {doneExpanded ? (
                  <ul className="space-y-px">
                    {allGroups.done.map(renderRow)}
                  </ul>
                ) : null}
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export { BerthTasksConsole as BerthTasks }
