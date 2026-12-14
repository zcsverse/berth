"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { Check, Lightbulb, Plus, Send, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  hasTextLibrary,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
} from "@/lib/transport"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { createTask } from "@/lib/agent/berth-tasks"
import { PERSONAL_TODOS_TOPIC, useDataReload } from "@/lib/data-watch"
import { toast } from "@/lib/notify"
import { runtimeBridgeOperation } from "@/lib/runtime-bridge"
import { cn } from "@/lib/utils"

/** 个人打卡与提醒：单机用文件，入网后只使用 Hub，不分项目，GUI 与 Agent MCP 共用同一份。 */
interface Todo {
  id: string
  title: string
  kind: "打卡" | "提醒" | string
  due: string | null
  done: string | null
  log: string[]
  streak: number
  path: string
  revision?: number
  markdown?: string
}

interface TodosList {
  today: string
  dir: string
  items: Todo[]
  readonly?: boolean
  generation?: number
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
  folderId?: number
  active: boolean
}) {
  const t = useTranslations("BerthTasks.todo")
  const hub = useTranslations("HubSync")
  const [editing, setEditing] = useState<Todo | null>(null)
  const request = useRef(0)
  const generation = useRef<number | undefined>(undefined)
  const locale = useLocale()
  const { send } = useSendToAgent()
  const [data, setData] = useState<TodosList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState<"daily" | "none" | null>(null)
  const workspace = useWorkspaceRuntimeActions()

  const call = useCallback(
    async <T = unknown,>(
      action: string,
      params: Record<string, unknown> = {}
    ) => {
      const response = await runtimeBridgeOperation<T>({
        method: `personal.${action}`,
        params: { today: localDay(), ...params },
      })
      if (!response.ok) throw new Error(response.error.message)
      return response.result
    },
    []
  )

  const load = useCallback(async () => {
    const token = ++request.current
    try {
      const list = await call<TodosList>("list")
      if (token !== request.current) return
      if (generation.current !== list.generation) {
        setEditing(null)
        setAdding(null)
        generation.current = list.generation
      }
      setData(list)
      setError(null)
    } catch (cause) {
      if (token === request.current)
        setError(String((cause as Error)?.message ?? cause))
    }
  }, [call])

  useEffect(() => {
    if (!active) return
    const subs = [
      subscribeHubSyncChanges((header) => {
        if (header.kind === "todo") void load()
      }),
      subscribeHubSyncCatalogSynced(load),
      subscribeHubSyncStatus((status) => {
        if (
          !hasTextLibrary(status) ||
          (generation.current != null &&
            generation.current !== status.sessionGeneration)
        ) {
          setEditing(null)
          setAdding(null)
          setData(null)
        }
        void load()
      }),
    ]
    let mounted = true
    void Promise.allSettled(subs).then(() => {
      if (mounted) void load()
    })
    return () => {
      mounted = false
      for (const sub of subs) void sub.then((stop) => stop()).catch(() => {})
    }
  }, [active, load])
  // Agent 经 MCP 或直接改了 personal/*.md 也会推送刷新
  useDataReload(PERSONAL_TODOS_TOPIC, load, active)

  const act = async (action: string, params: Record<string, unknown>) => {
    try {
      await call(action, { ...params, generation: data?.generation })
      return true
    } catch (cause) {
      toast.error(String((cause as Error)?.message ?? cause))
      return false
    } finally {
      await load()
    }
  }

  /** 提醒要认真做了：记成想法（原话是提醒标题）并打开，提醒本身删掉。 */
  const expand = async (todo: Todo) => {
    if (folderId == null) return
    const response = await createTask(folderId, {
      title: todo.title.slice(0, 60),
      idea: todo.markdown || todo.title,
    })
    if (!response.ok) return void toast.error(response.error.message)
    await act("remove", { id: todo.id, revision: todo.revision })
    workspace.openTaskTab({
      folderId,
      taskDirName: response.result.taskDirName,
      title: todo.title.slice(0, 60),
    })
  }

  const heading =
    "group/heading flex items-center gap-1.5 px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground"

  if (error || !data) {
    return (
      <div className="space-y-2 px-2 text-xs text-muted-foreground">
        <p>{error ?? t("loading")}</p>
      </div>
    )
  }

  const latest = editing && data.items.find((todo) => todo.id === editing.id)
  const stale = editing && latest?.revision !== editing.revision
  const isDaily = (todo: Todo) => todo.kind === "打卡"
  const daily = data.items.filter(isDaily)
  const reminders = data.items.filter(
    (todo) => !isDaily(todo) && (todo.done === null || todo.done === data.today)
  )
  const isDone = (todo: Todo) =>
    isDaily(todo) ? todo.log.includes(data.today) : todo.done !== null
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
          disabled={data.readonly}
          onClick={() => setAdding(kind)}
        >
          <Plus aria-hidden="true" className="size-3.5" />
        </button>
      </h3>
      {adding === kind && !data.readonly ? (
        <AddInput
          placeholder={
            kind === "daily" ? t("dailyPlaceholder") : t("reminderPlaceholder")
          }
          withDate={kind === "none"}
          today={data.today}
          onDone={(value) => {
            setAdding(null)
            if (value) void act("add", { kind, ...value })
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
                  disabled={data.readonly}
                  onClick={() =>
                    void act("toggle", {
                      id: todo.id,
                      checked: !done,
                      day: data.today,
                    })
                  }
                >
                  {done ? (
                    <Check
                      aria-hidden="true"
                      className="size-2.5"
                      strokeWidth={4}
                    />
                  ) : null}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (todo.revision != null) {
                      setEditing(todo)
                    } else if (todo.path) {
                      void workspace.openFilePreview(todo.path, { folderId })
                    }
                  }}
                  className={cn(
                    "min-w-0 flex-1 truncate text-left text-xs",
                    done && "text-muted-foreground"
                  )}
                >
                  {todo.title}
                </button>
                <span
                  className={cn(
                    "shrink-0 text-[11px] text-muted-foreground group-hover:hidden",
                    overdue && "text-destructive"
                  )}
                >
                  {isDaily(todo)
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
                  {folderId != null && !isDaily(todo) && !done ? (
                    <button
                      type="button"
                      className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                      title={t("expandToIdea")}
                      aria-label={t("expandToIdea")}
                      disabled={data.readonly}
                      onClick={() => void expand(todo)}
                    >
                      <Lightbulb aria-hidden="true" className="size-3.5" />
                    </button>
                  ) : null}
                  {folderId != null && !isDaily(todo) && !done ? (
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
                    disabled={data.readonly}
                    onClick={() =>
                      void act("remove", {
                        id: todo.id,
                        revision: todo.revision,
                      })
                    }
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
          {data.readonly
            ? hub("readonly")
            : left
              ? t("left", { count: left })
              : t("allDone")}
        </span>
      </div>
      {editing ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null)
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{editing.title}</DialogTitle>
            </DialogHeader>
            <Textarea
              className="min-h-48"
              aria-label={editing.title}
              readOnly={data.readonly}
              value={editing.markdown ?? ""}
              onChange={(event) =>
                setEditing({ ...editing, markdown: event.target.value })
              }
            />
            {!data.readonly && (
              <DialogFooter>
                <Button variant="outline" onClick={() => setEditing(null)}>
                  {hub("cancel")}
                </Button>
                {stale &&
                  (latest ? (
                    <Button
                      variant="outline"
                      onClick={() => setEditing(latest)}
                    >
                      {hub("reload")}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {hub("deletedRemotely")}
                    </span>
                  ))}
                <Button
                  disabled={Boolean(stale)}
                  onClick={async () => {
                    if (
                      await act("edit", {
                        id: editing.id,
                        revision: editing.revision,
                        markdown: editing.markdown,
                      })
                    )
                      setEditing(null)
                  }}
                >
                  {hub("save")}
                </Button>
              </DialogFooter>
            )}
          </DialogContent>
        </Dialog>
      ) : null}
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
