"use client"

import { useMemo, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { Check, ChevronLeft, ChevronRight, Clock } from "lucide-react"
import { Button } from "@/components/ui/button"
import { toast } from "@/lib/notify"
import {
  addPersonalTodo,
  localDay,
  notifyPersonalTodosChanged,
  updatePersonalTodo,
  type PersonalTodo,
} from "@/lib/todos/personal-todos"
import {
  effectiveTargetDate,
  groupAllTodos,
  moveToDay,
  WEEKDAY_KEYS,
} from "@/lib/todos/todo-grouping"
import { cn, isImeKey } from "@/lib/utils"
import { buildMonthGrid } from "./todo-date-time-picker"
import { openTodoTab } from "./todo-workspace-tabs"
import {
  TODO_DRAG_TYPE,
  usePersonalTodos,
  useTodoCalendarDay,
} from "./use-personal-todos"

/**
 * 待办日历：一格一天，直接看到每天的事。
 * 点某天，在格子里直接写待办：回车存下接着写下一条，点别处存下并收起，Esc 不存。
 * 点条目打开它，拖到别的天改期；左侧列表跟着列出选中那天的事。
 */
export function TodoCalendarTab({ visible }: { visible: boolean }) {
  const t = useTranslations("BerthTasks.todo")
  const locale = useLocale()
  const { data, error } = usePersonalTodos(visible)
  const selectedDay = useTodoCalendarDay((state) => state.day)
  const [dropDay, setDropDay] = useState<string | null>(null)
  /** 正在格子里写的那条。 */
  const [draft, setDraft] = useState<{ day: string; text: string } | null>(null)
  const today = data?.today ?? localDay()
  /** 正在看的月份，`YYYY-MM`；没翻过就跟着今天。 */
  const [picked, setPicked] = useState<string | null>(null)
  const [year, month] = (picked ?? today).split("-").map(Number)
  const readonly = Boolean(data?.readonly)

  const cells = useMemo(() => {
    const grid = buildMonthGrid(year, month - 1)
    // 最后一行全是下个月的就不要
    return grid.slice(0, grid[35].inMonth ? 42 : 35)
  }, [year, month])
  const byDay = useMemo(() => {
    const { open, done } = groupAllTodos(data?.items ?? [])
    const days = new Map<string, PersonalTodo[]>()
    for (const todo of [...open, ...done]) {
      const day = effectiveTargetDate(todo)
      if (day) days.set(day, [...(days.get(day) ?? []), todo])
    }
    return days
  }, [data?.items])

  const stepMonth = (delta: number) =>
    setPicked(localDay(new Date(year, month - 1 + delta, 1)).slice(0, 7))

  const move = async (id: string, day: string) => {
    const todo = data?.items.find((item) => item.id === id)
    const patch = todo && moveToDay(todo, day)
    if (!patch) return
    try {
      await updatePersonalTodo({ id, ...patch, generation: data?.generation })
      notifyPersonalTodosChanged({ type: "changed", id })
    } catch (cause) {
      toast.error(String((cause as Error)?.message ?? cause))
    }
  }

  const pickDay = (day: string) => {
    useTodoCalendarDay.setState({ day: day === today ? null : day })
    if (!readonly)
      setDraft((prev) => (prev?.day === day ? prev : { day, text: "" }))
  }

  const saveDraft = async (keepWriting: boolean) => {
    if (!draft) return
    const { day } = draft
    const title = draft.text.trim()
    setDraft(keepWriting && title ? { day, text: "" } : null)
    if (!title) return
    try {
      const created = await addPersonalTodo({
        title,
        due: day,
        generation: data?.generation,
      })
      notifyPersonalTodosChanged({ type: "changed", id: created.id })
    } catch (cause) {
      // 没存上的字放回去；已经在写别的就不打断
      setDraft((prev) => (prev?.text ? prev : { day, text: title }))
      toast.error(String((cause as Error)?.message ?? cause))
    }
  }

  const renderItem = (todo: PersonalTodo, day: string) => {
    const done = todo.status === "done"
    return (
      <button
        key={todo.id}
        type="button"
        title={todo.title}
        draggable={!readonly && !done}
        onDragStart={(event) => {
          event.dataTransfer.setData(TODO_DRAG_TYPE, todo.id)
          event.dataTransfer.effectAllowed = "move"
        }}
        onClick={(event) => {
          event.stopPropagation()
          openTodoTab(todo.id, todo.title)
        }}
        className={cn(
          "flex w-full shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-left text-xs",
          done
            ? "text-muted-foreground line-through hover:bg-accent"
            : day < today
              ? "bg-destructive/10 text-destructive hover:bg-destructive/15"
              : "bg-primary/10 text-foreground hover:bg-primary/20"
        )}
      >
        {done ? (
          <Check aria-hidden="true" className="size-3 shrink-0" />
        ) : todo.schedule?.enabled ? (
          <Clock aria-hidden="true" className="size-3 shrink-0" />
        ) : null}
        <span className="truncate">{todo.title}</span>
      </button>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-10 shrink-0 items-center gap-1 border-b border-border/50 px-3">
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">
          {new Intl.DateTimeFormat(locale, {
            year: "numeric",
            month: "long",
          }).format(new Date(year, month - 1, 1))}
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("prevMonth")}
          title={t("prevMonth")}
          onClick={() => stepMonth(-1)}
          className="size-7"
        >
          <ChevronLeft aria-hidden="true" className="size-4" />
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setPicked(null)
            useTodoCalendarDay.setState({ day: null })
          }}
          className="h-7 px-2.5 text-xs"
        >
          {t("today")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("nextMonth")}
          title={t("nextMonth")}
          onClick={() => stepMonth(1)}
          className="size-7"
        >
          <ChevronRight aria-hidden="true" className="size-4" />
        </Button>
      </header>
      {error ? (
        <div className="px-3 py-1.5 text-xs text-destructive">{error}</div>
      ) : null}

      <div className="grid shrink-0 grid-cols-7 border-b border-border/50">
        {WEEKDAY_KEYS.map((key) => (
          <span key={key} className="px-2.5 py-1 text-xs text-muted-foreground">
            {t(`weekdays.${key}`)}
          </span>
        ))}
      </div>
      <div className="grid min-h-0 flex-1 auto-rows-[minmax(6rem,1fr)] grid-cols-7 overflow-y-auto">
        {cells.map(({ ymd, day, inMonth }) => (
          <div
            key={ymd}
            data-date={ymd}
            onClick={() => pickDay(ymd)}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes(TODO_DRAG_TYPE)) return
              event.preventDefault()
              setDropDay(ymd)
            }}
            onDragLeave={() => setDropDay(null)}
            onDrop={(event) => {
              setDropDay(null)
              const id = event.dataTransfer.getData(TODO_DRAG_TYPE)
              if (!id) return
              event.preventDefault()
              void move(id, ymd)
            }}
            className={cn(
              "flex min-h-0 min-w-0 flex-col gap-0.5 border-r border-b border-border/50 p-1 nth-[7n]:border-r-0",
              !inMonth && "opacity-50",
              selectedDay === ymd && "bg-accent/50",
              dropDay === ymd && "ring-2 ring-primary ring-inset"
            )}
          >
            <button
              type="button"
              aria-label={ymd}
              aria-pressed={selectedDay === ymd}
              className={cn(
                "grid size-6 shrink-0 place-items-center rounded-full text-xs tabular-nums",
                ymd === today
                  ? "bg-primary font-semibold text-primary-foreground"
                  : "text-muted-foreground"
              )}
            >
              {day}
            </button>
            <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
              {byDay.get(ymd)?.map((todo) => renderItem(todo, ymd))}
              {draft?.day === ymd ? (
                <input
                  autoFocus
                  type="text"
                  value={draft.text}
                  aria-label={t("quickAddPlaceholder")}
                  onChange={(event) =>
                    setDraft({ day: ymd, text: event.target.value })
                  }
                  onClick={(event) => event.stopPropagation()}
                  onBlur={() => void saveDraft(false)}
                  onKeyDown={(event) => {
                    if (isImeKey(event)) return
                    if (event.key === "Enter") void saveDraft(true)
                    else if (event.key === "Escape") setDraft(null)
                  }}
                  className="w-full shrink-0 rounded border border-primary/60 bg-background px-1.5 py-0.5 text-xs outline-none"
                />
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
