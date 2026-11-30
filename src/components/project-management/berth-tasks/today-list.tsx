"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { Check, Lightbulb, Plus, Send, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { createTask } from "@/lib/agent/berth-tasks"
import { pluginTopic, useDataReload } from "@/lib/data-watch"
import { toast } from "@/lib/notify"
import { runPluginAction } from "@/lib/plugins/plugin-views"
import { toolAssets } from "@/lib/transport/tool-assets"
import { cn } from "@/lib/utils"

/** 打卡与提醒存在 `todos` 插件的数据里（个人、不分项目），读写只走它的脚本，Agent 用的是同一份。 */
const PLUGIN = "todos"
const SCRIPT = "ui/api.js"

interface Todo {
  id: string
  title: string
  repeat: "none" | "daily"
  due: string | null
  done: string | null
  log: string[]
  streak?: number
}

interface TodosList {
  today: string
  todayItems: Todo[]
  planned: Todo[]
}

/** 本地日期 `YYYY-MM-DD`（与插件 `dayOf` 一致）。 */
function localDay(date = new Date()) {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 侧栏「待办 · 今天」：每天打卡（连续天数）与提醒（今天到期的、以后的）。
 * 在分组标题上点 + 就地加一条；提醒可以交给当前 Agent，或展开成想法进事项。
 */
export function TodayList({
  folderId,
  active,
}: {
  folderId: number
  active: boolean
}) {
  const t = useTranslations("BerthTasks.todo")
  const locale = useLocale()
  const { activeFolder } = useActiveFolder()
  const { send } = useSendToAgent()
  const [data, setData] = useState<TodosList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState<"daily" | "none" | null>(null)
  const workspace = useWorkspaceRuntimeActions()

  const call = useCallback(
    async (input: Record<string, unknown>) => {
      const project = activeFolder
        ? {
            id: String(activeFolder.id),
            name: activeFolder.name,
            root: activeFolder.path,
          }
        : { id: String(folderId), name: "", root: "" }
      return runPluginAction({
        plugin: PLUGIN,
        script: SCRIPT,
        input: { today: localDay(), ...input },
        project,
      })
    },
    [activeFolder, folderId]
  )

  const load = useCallback(
    () =>
      call({ action: "list" })
        .then((result) => {
          const list = result as TodosList | null
          if (!list?.todayItems) throw new Error(t("pluginMissing"))
          setData(list)
          setError(null)
        })
        // 插件没装、停用或是旧版都读不到：统一提示，按钮负责装上或启用
        .catch(() => setError(t("pluginMissing"))),
    [call, t]
  )

  useEffect(() => {
    void load()
  }, [load])
  // Agent 经 `berth tools call todos` 改了插件存储也会推送
  useDataReload(pluginTopic(PLUGIN), load, active)

  const act = async (input: Record<string, unknown>) => {
    try {
      await call(input)
    } catch (cause) {
      toast.error(String((cause as Error)?.message ?? cause))
    }
    await load()
  }

  /** 提醒要认真做了：记成想法（原话是提醒标题）并打开，提醒本身删掉。 */
  const expand = async (todo: Todo) => {
    const response = await createTask(folderId, {
      title: todo.title.slice(0, 60),
      idea: todo.title,
    })
    if (!response.ok) return void toast.error(response.error.message)
    await act({ action: "remove", id: todo.id })
    workspace.openTaskTab({
      folderId,
      taskDirName: response.result.taskDirName,
      title: todo.title.slice(0, 60),
    })
  }

  /** 打卡与提醒的数据在 To-dos 插件里：没装就从插件仓库装，停用了就启用。 */
  const enableTodos = async () => {
    try {
      const listed = await toolAssets({ type: "list" })
      const tool =
        listed.type === "list"
          ? listed.tools.find((item) => item.id === PLUGIN)
          : undefined
      await toolAssets(
        tool
          ? { type: "set_enabled", id: PLUGIN, enabled: true }
          : { type: "install", source: PLUGIN }
      )
      await load()
    } catch (cause) {
      toast.error(String((cause as Error)?.message ?? cause))
    }
  }

  const heading =
    "group/heading flex items-center gap-1.5 px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground"

  if (error || !data) {
    return (
      <div className="space-y-2 px-2 text-xs text-muted-foreground">
        <p>{error ?? t("loading")}</p>
        {error ? (
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={() => void enableTodos()}
          >
            {t("enableTodos")}
          </Button>
        ) : null}
      </div>
    )
  }

  const daily = data.todayItems.filter((todo) => todo.repeat === "daily")
  const reminders = [
    ...data.todayItems.filter((todo) => todo.repeat !== "daily"),
    ...data.planned,
  ]
  const isDone = (todo: Todo) =>
    todo.repeat === "daily" ? todo.log.includes(data.today) : todo.done !== null
  const left = [...daily, ...reminders].filter((todo) => !isDone(todo)).length
  const date = new Date(`${data.today}T00:00:00`).toLocaleDateString(locale, {
    month: "long",
    day: "numeric",
    weekday: "short",
  })

  const section = (
    kind: "daily" | "none",
    title: string,
    items: Todo[],
    empty: string
  ) => (
    <section className="space-y-1">
      <h3 className={heading}>
        {title}
        <span className="rounded-full bg-muted px-1.5 font-mono text-[10px] tabular-nums">
          {items.filter(isDone).length}/{items.length}
        </span>
        <button
          type="button"
          className="ml-auto rounded p-0.5 opacity-0 hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/heading:opacity-100"
          aria-label={kind === "daily" ? t("newDaily") : t("newReminder")}
          title={kind === "daily" ? t("newDaily") : t("newReminder")}
          onClick={() => setAdding(kind)}
        >
          <Plus aria-hidden="true" className="size-3.5" />
        </button>
      </h3>
      {adding === kind ? (
        <AddInput
          placeholder={
            kind === "daily" ? t("dailyPlaceholder") : t("reminderPlaceholder")
          }
          withDate={kind === "none"}
          today={data.today}
          onDone={(value) => {
            setAdding(null)
            if (value) void act({ action: "add", repeat: kind, ...value })
          }}
        />
      ) : null}
      {items.length === 0 && adding !== kind ? (
        <p className="px-2 py-1 text-xs text-muted-foreground">{empty}</p>
      ) : (
        <ul className="space-y-px">
          {items.map((todo) => {
            const done = isDone(todo)
            const overdue = !done && todo.due !== null && todo.due <= data.today
            return (
              <li
                key={todo.id}
                className="group flex min-h-8 items-center gap-2 rounded-md px-2 py-1 hover:bg-accent/60"
              >
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={done}
                  aria-label={todo.title}
                  className={cn(
                    "grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]",
                    done
                      ? "border-chart-2 bg-chart-2 text-background"
                      : "border-muted-foreground/70 hover:border-foreground"
                  )}
                  onClick={() => void act({ action: "toggle", id: todo.id })}
                >
                  {done ? (
                    <Check
                      aria-hidden="true"
                      className="size-2.5"
                      strokeWidth={4}
                    />
                  ) : null}
                </button>
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-xs",
                    done && "text-muted-foreground"
                  )}
                >
                  {todo.title}
                </span>
                <span
                  className={cn(
                    "shrink-0 text-[11px] text-muted-foreground group-hover:hidden",
                    overdue && "text-destructive"
                  )}
                >
                  {todo.repeat === "daily"
                    ? todo.streak
                      ? t("streak", { count: todo.streak })
                      : null
                    : todo.due
                      ? todo.due <= data.today
                        ? t("dueToday")
                        : todo.due.slice(5)
                      : null}
                </span>
                <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                  {todo.repeat !== "daily" && !done ? (
                    <button
                      type="button"
                      className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                      title={t("expandToIdea")}
                      aria-label={t("expandToIdea")}
                      onClick={() => void expand(todo)}
                    >
                      <Lightbulb aria-hidden="true" className="size-3.5" />
                    </button>
                  ) : null}
                  {todo.repeat !== "daily" && !done ? (
                    <button
                      type="button"
                      className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                      title={t("handToAgent")}
                      aria-label={t("handToAgent")}
                      onClick={() =>
                        void send(t("handToAgentPrompt", { title: todo.title }))
                      }
                    >
                      <Send aria-hidden="true" className="size-3.5" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-destructive"
                    title={t("remove")}
                    aria-label={t("remove")}
                    onClick={() => void act({ action: "remove", id: todo.id })}
                  >
                    <X aria-hidden="true" className="size-3.5" />
                  </button>
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )

  return (
    <section className="space-y-3 text-sm">
      <div className="flex items-baseline justify-between px-2">
        <span className="text-sm font-semibold">{date}</span>
        <span className="text-[11px] text-muted-foreground">
          {left ? t("left", { count: left }) : t("allDone")}
        </span>
      </div>
      {section("daily", t("daily"), daily, t("dailyEmpty"))}
      {section("none", t("reminders"), reminders, t("remindersEmpty"))}
    </section>
  )
}

/** 就地加一条：回车保存，Esc 放弃；提醒可带日期。 */
function AddInput({
  placeholder,
  withDate,
  today,
  onDone,
}: {
  placeholder: string
  withDate: boolean
  today: string
  onDone: (value: { title: string; due?: string } | null) => void
}) {
  const [title, setTitle] = useState("")
  const [due, setDue] = useState(today)
  const settled = useRef(false)
  const finish = (value: { title: string; due?: string } | null) => {
    if (settled.current) return
    settled.current = true
    onDone(value)
  }
  const submit = () =>
    finish(
      title.trim()
        ? { title: title.trim(), ...(withDate ? { due } : {}) }
        : null
    )
  return (
    <div
      className="flex items-center gap-1 rounded-md border border-primary/60 bg-background pr-1"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          submit()
      }}
    >
      <input
        autoFocus
        value={title}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-8 min-w-0 flex-1 bg-transparent px-2 text-xs outline-none placeholder:text-muted-foreground"
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") finish(null)
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit()
          }
        }}
      />
      {withDate ? (
        <input
          type="date"
          value={due}
          aria-label={placeholder}
          className="h-6 w-[7.5rem] shrink-0 rounded bg-muted px-1 text-[11px] outline-none"
          onChange={(event) => setDue(event.target.value)}
        />
      ) : null}
    </div>
  )
}
