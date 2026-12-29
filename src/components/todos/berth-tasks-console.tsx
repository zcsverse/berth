"use client"

import { useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertCircle,
  CalendarDays,
  Check,
  Clock,
  Loader2,
  Search,
  X,
} from "lucide-react"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
} from "@/components/layout/sidebar/sidebar-header"
import {
  buildTodoTabId,
  TODO_CALENDAR_TAB_ID,
} from "@/lib/files/file-workspace-tab"
import { toast } from "@/lib/notify"
import {
  addPersonalTodo,
  localDay,
  notifyPersonalTodosChanged,
  offsetDay,
  removePersonalTodo,
  updatePersonalTodo,
  type PersonalTodo,
} from "@/lib/todos/personal-todos"
import {
  effectiveTargetDate,
  groupForDay,
  isRecurringSchedule,
  searchTodos,
} from "@/lib/todos/todo-grouping"
import { cn, isImeKey } from "@/lib/utils"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { formatScheduleSummary } from "./todo-editor-tab"
import {
  closeTodoTab,
  openTodoCalendarTab,
  openTodoTab,
} from "./todo-workspace-tabs"
import {
  TODO_DRAG_TYPE,
  usePersonalTodos,
  useTodoCalendarDay,
  useTodoSearch,
} from "./use-personal-todos"

const inputClass =
  "h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs outline-none placeholder:text-muted-foreground focus:border-primary/70"

interface BerthTasksConsoleProps {
  className?: string
  /** 侧栏「待办」处于激活可见状态。 */
  surfaceActive?: boolean
}

/**
 * 待办侧栏：一个列表，列出日历里选中那天的事（默认今天）和没有日期、重复的；
 * 其他日子在中间的日历上看。顶部一行就地新建，排在选中那天。
 * 搜索时只列找到的待办（含做完的），没输入时不列。
 * 点击任意条目直接在中间工作区以独立可编辑 Tab 打开，全程零弹窗。
 */
export function BerthTasksConsole({
  className,
  surfaceActive = true,
}: BerthTasksConsoleProps) {
  const t = useTranslations("BerthTasks.todo")
  const { data, error } = usePersonalTodos(surfaceActive)
  const [draftTitle, setDraftTitle] = useState("")
  const [submitting, setSubmitting] = useState(false)
  // 刚在这里勾掉的先留在原处，点错了能取消；离开侧栏后不再列出
  const [justDone, setJustDone] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    if (!surfaceActive) return
    return () => setJustDone(new Set())
  }, [surfaceActive])
  const selectedDay = useTodoCalendarDay((state) => state.day)

  const query = useTodoSearch((state) => state.query)
  const searching = query !== null
  const setQuery = (next: string | null) =>
    useTodoSearch.setState({ query: next })

  const activeFileTabId = useWorkspaceFileStore((s) => s.activeFileTabId)

  const today = data?.today ?? localDay()
  const tomorrow = offsetDay(today, 1)
  const readonly = Boolean(data?.readonly)

  const day = selectedDay ?? today
  const groups = useMemo(
    () => groupForDay(data?.items ?? [], day, today, justDone),
    [data?.items, day, today, justDone]
  )

  const handleQuickAdd = async () => {
    const title = draftTitle.trim()
    if (!title || readonly || submitting) return
    setSubmitting(true)
    try {
      const created = await addPersonalTodo({
        title,
        due: day,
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
    if (nextStatus === "done") setJustDone((ids) => new Set(ids).add(todo.id))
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
    // 就是标题上那天的不再写一遍；今年的不写年份
    const dueText =
      todo.due && (searching || todo.due !== day)
        ? formatDateGroupLabel(todo.due).replace(`${today.slice(0, 4)}-`, "")
        : null

    return (
      <li
        key={todo.id}
        draggable={!readonly && !isDone && effectiveTargetDate(todo) !== null}
        onDragStart={(event) => {
          event.dataTransfer.setData(TODO_DRAG_TYPE, todo.id)
          event.dataTransfer.effectAllowed = "move"
        }}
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

  const renderSection = (
    label: string,
    list: readonly PersonalTodo[],
    className = "text-muted-foreground"
  ) =>
    list.length > 0 ? (
      <section className="space-y-0.5">
        <h3 className={cn("px-2 text-[11px] font-medium", className)}>
          {label}
        </h3>
        <ul className="space-y-px">{list.map(renderRow)}</ul>
      </section>
    ) : null

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
      <SidebarHeaderActions>
        <SidebarHeaderButton
          icon={searching ? X : Search}
          label={t(searching ? "closeSearch" : "search")}
          onClick={() => setQuery(searching ? null : "")}
        />
        {searching ? null : (
          <SidebarHeaderButton
            icon={CalendarDays}
            label={t("scheduled")}
            active={activeFileTabId === TODO_CALENDAR_TAB_ID}
            onClick={() => openTodoCalendarTab(t("scheduled"))}
          />
        )}
      </SidebarHeaderActions>

      {/* 列表顶部一行：平时就地新建，搜索时输入搜索词 */}
      {searching ? (
        <div className="shrink-0 border-b border-border/50 px-2 py-2">
          <input
            key="search"
            type="text"
            autoFocus
            value={query}
            placeholder={t("search")}
            aria-label={t("search")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !isImeKey(event)) setQuery(null)
            }}
            className={inputClass}
          />
        </div>
      ) : !readonly ? (
        <div className="shrink-0 border-b border-border/50 px-2 py-2">
          <input
            type="text"
            value={draftTitle}
            placeholder={t("quickAddPlaceholder")}
            aria-label={t("quickAddPlaceholder")}
            disabled={submitting}
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !isImeKey(event)) {
                event.preventDefault()
                void handleQuickAdd()
              }
            }}
            className={inputClass}
          />
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto px-1.5 py-2">
        {error ? (
          <div className="px-2 py-1 text-xs text-destructive">{error}</div>
        ) : null}

        {searching ? (
          <ul className="space-y-px">
            {searchTodos(data?.items ?? [], query).map(renderRow)}
          </ul>
        ) : (
          <div className="space-y-3">
            {renderSection(t("overdue"), groups.overdue, "text-destructive")}
            {renderSection(formatDateGroupLabel(day), groups.day)}
            {renderSection(t("noDate"), groups.undated)}
            {renderSection(t("recurring"), groups.recurring)}
          </div>
        )}
      </div>
    </div>
  )
}

export { BerthTasksConsole as BerthTasks }
