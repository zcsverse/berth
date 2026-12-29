"use client"

import { useMemo, useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { ChevronLeft, ChevronRight, X } from "lucide-react"
import { localDay, offsetDay } from "@/lib/todos/personal-todos"
import { WEEKDAY_KEYS } from "@/lib/todos/todo-grouping"
import { cn } from "@/lib/utils"

/** 快捷时间预设胶囊。 */
export const QUICK_TIME_PRESETS = [
  "09:00",
  "12:00",
  "14:00",
  "18:00",
  "21:00",
] as const

export interface CalendarCell {
  ymd: string
  day: number
  inMonth: boolean
}

/** 解析 `YYYY-MM-DD` 为 `{ year, monthIndex }`（失败回退到当天）。 */
function parseYearMonth(ymd: string | null | undefined): {
  year: number
  monthIndex: number
} {
  if (ymd && /^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    const [y, m] = ymd.split("-").map(Number)
    if (y && m >= 1 && m <= 12) {
      return { year: y, monthIndex: m - 1 }
    }
  }
  const now = new Date()
  return { year: now.getFullYear(), monthIndex: now.getMonth() }
}

/** 计算给定基准日期的下一个周一（若当天为周一，返回 7 天后的下周一）。 */
export function nextMondayFrom(baseYmd: string): string {
  const [y, m, d] = baseYmd.split("-").map(Number)
  if (!y || !m || !d) return localDay()
  const base = new Date(y, m - 1, d)
  // JS getDay(): 0=周日, 1=周一..6=周六
  const dow = base.getDay()
  const delta = dow === 1 ? 7 : (8 - dow) % 7 || 7
  base.setDate(base.getDate() + delta)
  return localDay(base)
}

/** 生成 6 行 × 7 列（周一为首列）的月历网格数据。 */
export function buildMonthGrid(
  year: number,
  monthIndex: number
): CalendarCell[] {
  const firstOfMonth = new Date(year, monthIndex, 1)
  // 周一=0 .. 周日=6
  const startOffset = (firstOfMonth.getDay() + 6) % 7
  const gridStart = new Date(year, monthIndex, 1 - startOffset)
  const cells: CalendarCell[] = []
  for (let i = 0; i < 42; i++) {
    const cellDate = new Date(
      gridStart.getFullYear(),
      gridStart.getMonth(),
      gridStart.getDate() + i
    )
    cells.push({
      ymd: localDay(cellDate),
      day: cellDate.getDate(),
      inMonth:
        cellDate.getFullYear() === year && cellDate.getMonth() === monthIndex,
    })
  }
  return cells
}

/**
 * Apple 风格紧凑月历：
 * 顶部月份标题 + 左右切月按钮 + 7 列星期表头 + 圆形高亮日期网格。
 */
export function MiniCalendar({
  value,
  today,
  onChange,
}: {
  value: string | null
  today: string
  onChange: (ymd: string) => void
}) {
  const t = useTranslations("BerthTasks.todo")
  const locale = useLocale()
  const initial = parseYearMonth(value ?? today)
  const [cursor, setCursor] = useState(initial)

  const cells = useMemo(
    () => buildMonthGrid(cursor.year, cursor.monthIndex),
    [cursor.year, cursor.monthIndex]
  )

  const monthTitle = useMemo(() => {
    const d = new Date(cursor.year, cursor.monthIndex, 1)
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "long",
    }).format(d)
  }, [cursor.year, cursor.monthIndex, locale])

  const stepMonth = (delta: number) => {
    setCursor((prev) => {
      const next = new Date(prev.year, prev.monthIndex + delta, 1)
      return { year: next.getFullYear(), monthIndex: next.getMonth() }
    })
  }

  return (
    <div className="select-none space-y-2">
      <div className="flex items-center justify-between px-0.5">
        <span className="text-xs font-semibold tracking-tight text-foreground">
          {monthTitle}
        </span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-label={t("prevMonth")}
            onClick={() => stepMonth(-1)}
            className="grid size-6 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ChevronLeft aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={t("nextMonth")}
            onClick={() => stepMonth(1)}
            className="grid size-6 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ChevronRight aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-7 gap-y-0.5 text-center">
        {WEEKDAY_KEYS.map((key) => (
          <span
            key={key}
            className="py-0.5 text-[10px] font-medium text-muted-foreground/80"
          >
            {t(`weekdaysShort.${key}`)}
          </span>
        ))}

        {cells.map((cell) => {
          const isSelected = value === cell.ymd
          const isToday = today === cell.ymd
          return (
            <button
              key={cell.ymd}
              type="button"
              data-date={cell.ymd}
              aria-label={cell.ymd}
              aria-pressed={isSelected}
              onClick={() => onChange(cell.ymd)}
              className={cn(
                "mx-auto grid size-7 place-items-center rounded-full text-xs tabular-nums transition-colors",
                isSelected
                  ? "bg-primary font-semibold text-primary-foreground shadow-xs"
                  : isToday
                    ? "font-semibold text-primary ring-1 ring-primary/40 hover:bg-primary/10"
                    : cell.inMonth
                      ? "text-foreground hover:bg-muted"
                      : "text-muted-foreground/35 hover:bg-muted/50"
              )}
            >
              {cell.day}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** 选日期：今天、明天、下周一，或在月历上点；已有日期时可清除。 */
export function DuePicker({
  value,
  today,
  onChange,
}: {
  value: string | null
  today: string
  onChange: (due: string | null) => void
}) {
  const t = useTranslations("BerthTasks.todo")
  const presets = [
    ["dueToday", today],
    ["tomorrow", offsetDay(today, 1)],
    ["nextMonday", nextMondayFrom(today)],
  ] as const
  return (
    <>
      <div className="flex items-center gap-1">
        {presets.map(([key, day]) => (
          <button
            key={key}
            type="button"
            onClick={() => onChange(day)}
            className={cn(
              "flex-1 rounded-full py-1 text-xs transition-colors",
              value === day
                ? "bg-primary/15 font-medium text-primary"
                : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
            )}
          >
            {t(key)}
          </button>
        ))}
        {value ? (
          <button
            type="button"
            aria-label={t("clear")}
            title={t("clear")}
            onClick={() => onChange(null)}
            className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        ) : null}
      </div>
      <MiniCalendar value={value} today={today} onChange={onChange} />
    </>
  )
}

function clampTwoDigit(raw: string, max: number, fallback: number): string {
  const parsed = Number.parseInt(raw, 10)
  if (Number.isNaN(parsed)) return String(fallback).padStart(2, "0")
  const clamped = Math.min(max, Math.max(0, parsed))
  return String(clamped).padStart(2, "0")
}

function splitTime(value: string): [string, string] {
  const match = value.trim().match(/^(\d{1,2}):(\d{1,2})$/)
  if (!match) return ["09", "00"]
  return [clampTwoDigit(match[1], 23, 9), clampTwoDigit(match[2], 59, 0)]
}

/**
 * Apple 风格精确时间输入：
 * 两个独立 2 位数字框（HH : MM），支持直接键入精确数字与上下键微调，
 * 下方附极简快捷时间胶囊（09:00 / 12:00 / 14:00 / 18:00 / 21:00）。
 */
export function TimeInput({
  value,
  onChange,
}: {
  value: string
  onChange: (hhmm: string) => void
}) {
  const t = useTranslations("BerthTasks.todo")
  const [propHour, propMinute] = splitTime(value)
  // 仅在对应输入框编辑中保存局部草稿，未编辑时直接展示外部规范值。
  const [hourDraft, setHourDraft] = useState<string | null>(null)
  const [minuteDraft, setMinuteDraft] = useState<string | null>(null)
  const minuteRef = useRef<HTMLInputElement>(null)

  const displayHour = hourDraft ?? propHour
  const displayMinute = minuteDraft ?? propMinute

  const commit = (nextHourRaw: string, nextMinuteRaw: string) => {
    const h = clampTwoDigit(nextHourRaw, 23, Number(propHour))
    const m = clampTwoDigit(nextMinuteRaw, 59, Number(propMinute))
    setHourDraft(null)
    setMinuteDraft(null)
    const next = `${h}:${m}`
    if (next !== `${propHour}:${propMinute}`) {
      onChange(next)
    }
  }

  const stepHour = (delta: number) => {
    const base = Number.parseInt(displayHour, 10)
    const nextNum = ((Number.isNaN(base) ? 9 : base) + delta + 24) % 24
    const nextH = String(nextNum).padStart(2, "0")
    setHourDraft(null)
    onChange(`${nextH}:${propMinute}`)
  }

  const stepMinute = (delta: number) => {
    const base = Number.parseInt(displayMinute, 10)
    const nextNum = ((Number.isNaN(base) ? 0 : base) + delta + 60) % 60
    const nextM = String(nextNum).padStart(2, "0")
    setMinuteDraft(null)
    onChange(`${propHour}:${nextM}`)
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-center gap-1 rounded-xl border border-border/70 bg-muted/35 px-3 py-1.5">
        <input
          type="text"
          inputMode="numeric"
          maxLength={2}
          aria-label={t("hour")}
          value={displayHour}
          onFocus={(event) => {
            setHourDraft(propHour)
            event.currentTarget.select()
          }}
          onChange={(event) => {
            const digits = event.target.value.replace(/\D/g, "").slice(0, 2)
            setHourDraft(digits)
            if (digits.length === 2) {
              commit(digits, minuteDraft ?? propMinute)
              minuteRef.current?.focus()
              minuteRef.current?.select()
            }
          }}
          onBlur={() => {
            if (hourDraft !== null) {
              commit(hourDraft, minuteDraft ?? propMinute)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp") {
              event.preventDefault()
              stepHour(1)
            } else if (event.key === "ArrowDown") {
              event.preventDefault()
              stepHour(-1)
            } else if (event.key === "Enter") {
              event.preventDefault()
              commit(hourDraft ?? propHour, minuteDraft ?? propMinute)
            }
          }}
          className="w-9 rounded-md bg-transparent py-0.5 text-center font-mono text-sm font-semibold tabular-nums text-foreground outline-none focus:bg-background focus:ring-1 focus:ring-primary/50"
        />
        <span
          aria-hidden="true"
          className="font-mono text-sm font-semibold text-muted-foreground"
        >
          :
        </span>
        <input
          ref={minuteRef}
          type="text"
          inputMode="numeric"
          maxLength={2}
          aria-label={t("minute")}
          value={displayMinute}
          onFocus={(event) => {
            setMinuteDraft(propMinute)
            event.currentTarget.select()
          }}
          onChange={(event) => {
            const digits = event.target.value.replace(/\D/g, "").slice(0, 2)
            setMinuteDraft(digits)
            if (digits.length === 2) {
              commit(hourDraft ?? propHour, digits)
            }
          }}
          onBlur={() => {
            if (minuteDraft !== null) {
              commit(hourDraft ?? propHour, minuteDraft)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp") {
              event.preventDefault()
              stepMinute(1)
            } else if (event.key === "ArrowDown") {
              event.preventDefault()
              stepMinute(-1)
            } else if (event.key === "Enter") {
              event.preventDefault()
              commit(hourDraft ?? propHour, minuteDraft ?? propMinute)
            }
          }}
          className="w-9 rounded-md bg-transparent py-0.5 text-center font-mono text-sm font-semibold tabular-nums text-foreground outline-none focus:bg-background focus:ring-1 focus:ring-primary/50"
        />
      </div>

      <div className="flex items-center justify-between gap-1">
        {QUICK_TIME_PRESETS.map((preset) => {
          const active = `${propHour}:${propMinute}` === preset
          return (
            <button
              key={preset}
              type="button"
              onClick={() => {
                setHourDraft(null)
                setMinuteDraft(null)
                onChange(preset)
              }}
              className={cn(
                "flex-1 rounded-full py-1 text-[11px] tabular-nums transition-colors",
                active
                  ? "bg-primary/15 font-medium text-primary"
                  : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              {preset}
            </button>
          )
        })}
      </div>
    </div>
  )
}
