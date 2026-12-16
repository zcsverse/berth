"use client"

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Loader2,
  Square,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react"
import { viewerFallback } from "@/components/files/formats/shared/viewer-states"
import { useMarkdownLivePreview } from "@/components/files/formats/text/use-markdown-live-preview"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { findAgentProfile, useAgentProfiles } from "@/hooks/use-agent-profiles"
import { useEditorFont, useZoomLevel } from "@/hooks/use-appearance"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import {
  listExpertDevices,
  type ExpertDeviceInfo,
  type ExpertRuntimeEntry,
  type WorkspaceTarget,
} from "@/lib/agent/berth-group"
import { getTerminalSession } from "@/lib/api"
import { PERSONAL_TODOS_TOPIC, useDataReload } from "@/lib/data-watch"
import type { TodoWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { toast } from "@/lib/notify"
import { tabFromDescriptor } from "@/lib/terminal/create-and-open-primary-terminal"
import {
  localDay,
  notifyPersonalTodosChanged,
  offsetDay,
  readPersonalTodo,
  removePersonalTodo,
  subscribePersonalTodosChanged,
  updatePersonalTodo,
  type PersonalTodo,
  type TodoLastRun,
  type TodoSchedule,
  type TodoScheduleKind,
} from "@/lib/todos/personal-todos"
import {
  parseDailyAt,
  parseOnceAt,
  parseWeeklyAt,
  WEEKDAY_KEYS,
  type WeekdayKey,
} from "@/lib/todos/todo-grouping"
import {
  hasTextLibrary,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
} from "@/lib/transport"
import type { AgentProfileSummary } from "@/lib/transport/launchbar"
import type { FolderDetail } from "@/lib/types"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabActions } from "@/stores/tab-store"
import { useExperts, type ExpertEntry } from "../group/expert-editor"
import {
  useExpertConfigs,
  useGlobalExpertRuntimes,
} from "../group/group-experts"
import {
  MiniCalendar,
  nextMondayFrom,
  TimeInput,
} from "./todo-date-time-picker"
import { closeTodoTab, updateTodoTabTitle } from "./todo-workspace-tabs"

// 与文件编辑器和任务正文复用同一 CodeMirror 实例，打开待办 Tab 时懒加载。
const LazyCodeEditor = lazy(() =>
  import("@/components/editor/code-editor").then((m) => ({
    default: m.CodeEditor,
  }))
)

const AUTOSAVE_DELAY_MS = 500

type ScheduleDraftMode = "off" | "once" | "daily" | "weekly" | "cron"

/** 解析执行者可读标签：优先群组 ACP 成员名，其次终端 Agent / 专家（如 `Claude / 架构师`）。 */
function resolveRunnerLabel(
  agentId: string | null | undefined,
  expertId: string | null | undefined,
  memberId: string | null | undefined,
  agents: readonly AgentProfileSummary[],
  experts: readonly ExpertEntry[]
): string | null {
  if (memberId) {
    return (
      experts.find((entry) => entry.id === memberId)?.expert.name || memberId
    )
  }
  const agentName = agentId
    ? (findAgentProfile(agents, agentId)?.name ?? agentId)
    : null
  const expertName = expertId
    ? experts.find((entry) => entry.id === expertId)?.expert.name || expertId
    : null
  const parts = [agentName, expertName].filter((s): s is string => Boolean(s))
  return parts.length > 0 ? parts.join(" / ") : null
}

/** 从目录路径解析可读目录名（优先匹配已登记项目名，否则取路径末段）。 */
function resolveProjectLabel(
  projectPath: string | null | undefined,
  folders: readonly FolderDetail[]
): string | null {
  const trimmed = projectPath?.trim()
  if (!trimmed) return null
  const matched = folders.find((f) => f.path === trimmed)
  if (matched?.name) return matched.name
  const normalized = trimmed.replace(/[\\/]+$/, "")
  const parts = normalized.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/** 解析逻辑目录目标或旧 `project` 路径的可读名称。 */
function resolveTargetLabel(
  target: WorkspaceTarget | null | undefined,
  projectPath: string | null | undefined,
  folders: readonly FolderDetail[],
  globalDefaultLabel?: string
): string | null {
  if (target) {
    if (target.kind === "globalDefault") return globalDefaultLabel ?? null
    if (target.kind === "project") return target.name
    if (target.kind === "localPath") {
      return resolveProjectLabel(target.path, folders)
    }
  }
  return resolveProjectLabel(projectPath, folders)
}

/**
 * 中间工作区待办直接编辑页：
 * 顶部文档级标题与克制元信息控件条（状态、日期、定时含 Agent/专家选择、上次执行状态与终端直达、删除）；
 * 下方复用 CodeMirror + Markdown Live Preview 实时渲染编辑区。
 * 无弹窗、无只读阻断、500ms 防抖自动保存 + 失焦/切 Tab/卸载立即落盘。
 */
export function TodoEditorTab({
  tab,
  active = true,
}: {
  tab: TodoWorkspaceTab
  active?: boolean
}) {
  const t = useTranslations("BerthTasks.todo")
  const { openFilePreview } = useWorkspaceRuntimeActions()
  const { openTerminalTab } = useTabActions()
  const { agents } = useAgentProfiles(0)
  const { catalog } = useExperts(0)
  const { entries: globalRuntimes } = useGlobalExpertRuntimes()
  const experts = catalog?.experts ?? []
  const allFolders = useAppWorkspaceStore((state) => state.allFolders)
  const projectFolders = useMemo(() => {
    const seen = new Set<string>()
    return allFolders.filter((folder) => {
      if (folder.kind === "chat" || folder.id <= 0 || !folder.path) return false
      if (seen.has(folder.path)) return false
      seen.add(folder.path)
      return true
    })
  }, [allFolders])

  const [devices, setDevices] = useState<ExpertDeviceInfo[]>([])
  const [localDeviceId, setLocalDeviceId] = useState<string>("")
  const [localDeviceName, setLocalDeviceName] = useState<string>("")

  useEffect(() => {
    let mounted = true
    void listExpertDevices().then((res) => {
      if (!mounted || !res.ok) return
      setDevices(res.result.devices)
      setLocalDeviceId(res.result.localDeviceId)
      setLocalDeviceName(res.result.localDeviceName)
    })
    return () => {
      mounted = false
    }
  }, [])

  const { zoomLevel } = useZoomLevel()
  const { editorFontStack, editorFontSize, editorLigatures, editorVim } =
    useEditorFont()
  const markdownLivePreview = useMarkdownLivePreview({
    enabled: true,
    path: "",
    docDir: null,
    previewRoot: null,
    owningFolder: null,
    openFilePreview,
  })

  const [todo, setTodo] = useState<PersonalTodo | null>(null)
  const [title, setTitle] = useState(tab.title)
  const [markdown, setMarkdown] = useState("")
  const [readonly, setReadonly] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dueOpen, setDueOpen] = useState(false)
  const [scheduleOpen, setScheduleOpen] = useState(false)

  // 根据待办关联的项目目录匹配 folderId，读取同源项目群组 ACP 专家成员列表。
  const selectedFolderId = useMemo(() => {
    if (!todo?.project) return null
    return (
      projectFolders.find((folder) => folder.path === todo.project)?.id ?? null
    )
  }, [projectFolders, todo?.project])

  const folderExpertConfigs = useExpertConfigs((state) =>
    selectedFolderId != null ? state.byFolder[selectedFolderId] : undefined
  )
  useEffect(() => {
    if (selectedFolderId != null) {
      void useExpertConfigs.getState().reload(selectedFolderId)
    }
  }, [selectedFolderId])

  // 合并全局已配置 ACP 专家 + 当前选定项目内的群组 ACP 成员（无需先选项目即可直选全局专家）。
  const groupMemberIds = useMemo(() => {
    const set = new Set<string>()
    for (const entry of globalRuntimes) {
      if (entry.config?.agent) set.add(entry.id)
    }
    if (folderExpertConfigs) {
      for (const id of Object.keys(folderExpertConfigs)) {
        if (folderExpertConfigs[id]) set.add(id)
      }
    }
    return [...set]
  }, [folderExpertConfigs, globalRuntimes])

  // 最新可保存的本地草稿与已落盘基线，避免闭包读到旧值。
  const todoRef = useRef<PersonalTodo | null>(null)
  const draftRef = useRef({ title: tab.title, markdown: "" })
  const savedRef = useRef({ title: tab.title, markdown: "" })
  const dirtyRef = useRef(false)
  const savingRef = useRef(false)
  const composingRef = useRef(false)
  const timerRef = useRef<number | null>(null)
  const loadSeqRef = useRef(0)
  const prevActiveRef = useRef(active)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const applyLoaded = useCallback((loaded: PersonalTodo) => {
    todoRef.current = loaded
    setTodo(loaded)
    setError(null)
    updateTodoTabTitle(loaded.id, loaded.title)
    // 仅在本地无未保存修改时覆盖编辑区，避免打断用户输入。
    if (!dirtyRef.current) {
      setTitle(loaded.title)
      setMarkdown(loaded.markdown)
      draftRef.current = { title: loaded.title, markdown: loaded.markdown }
      savedRef.current = { title: loaded.title, markdown: loaded.markdown }
    }
  }, [])

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    try {
      const loaded = await readPersonalTodo(tab.todoId)
      if (seq !== loadSeqRef.current) return
      applyLoaded(loaded)
    } catch (cause) {
      if (seq !== loadSeqRef.current) return
      const message = String((cause as Error)?.message ?? cause)
      if (message.toLowerCase().includes("not found")) {
        closeTodoTab(tab.todoId)
        return
      }
      setError(message)
    }
  }, [applyLoaded, tab.todoId])

  useEffect(() => {
    dirtyRef.current = false
    void load()
  }, [load])

  useEffect(() => {
    const hubSubs = [
      subscribeHubSyncChanges((header) => {
        if (header.kind === "todo" && header.id === tab.todoId) {
          void load()
        }
      }),
      subscribeHubSyncCatalogSynced(() => {
        void load()
      }),
      subscribeHubSyncStatus((status) => {
        setReadonly(Boolean(status.readonly))
        if (hasTextLibrary(status)) {
          void load()
        }
      }),
    ]
    void Promise.allSettled(hubSubs)
    const stopLocal = subscribePersonalTodosChanged((event) => {
      if (event.type === "removed" && event.id === tab.todoId) {
        closeTodoTab(tab.todoId)
        return
      }
      if (event.type === "changed" && (!event.id || event.id === tab.todoId)) {
        void load()
      }
    })
    return () => {
      stopLocal()
      for (const sub of hubSubs) {
        void sub.then((stop) => stop()).catch(() => {})
      }
    }
  }, [load, tab.todoId])

  useDataReload(PERSONAL_TODOS_TOPIC, load, true)

  /** 立即落盘标题与正文修改（静默保存，成功不弹 toast）。 */
  const flushSave = useCallback(async () => {
    clearTimer()
    if (readonly || !dirtyRef.current || savingRef.current) return
    const current = todoRef.current
    if (!current) return

    const nextTitle = draftRef.current.title.trim() || current.title
    const nextMarkdown = draftRef.current.markdown
    const titleChanged = nextTitle !== savedRef.current.title
    const bodyChanged = nextMarkdown !== savedRef.current.markdown
    if (!titleChanged && !bodyChanged) {
      dirtyRef.current = false
      return
    }

    savingRef.current = true
    try {
      const updated = await updatePersonalTodo({
        id: current.id,
        ...(titleChanged ? { title: nextTitle } : {}),
        ...(bodyChanged ? { markdown: nextMarkdown } : {}),
      })
      todoRef.current = updated
      setTodo(updated)
      savedRef.current = {
        title: updated.title,
        markdown: updated.markdown,
      }
      // 若保存期间用户没有继续改动，清脏标记。
      if (
        (draftRef.current.title.trim() || current.title) === updated.title &&
        draftRef.current.markdown === updated.markdown
      ) {
        dirtyRef.current = false
      }
      updateTodoTabTitle(updated.id, updated.title)
      notifyPersonalTodosChanged({ type: "changed", id: updated.id })
    } catch (cause) {
      toast.error(String((cause as Error)?.message ?? cause))
    } finally {
      savingRef.current = false
      // 如果保存期间用户继续输入，再排一次防抖落盘。
      if (dirtyRef.current && !composingRef.current) {
        timerRef.current = window.setTimeout(() => {
          void flushSave()
        }, AUTOSAVE_DELAY_MS)
      }
    }
  }, [clearTimer, readonly])

  const scheduleAutosave = useCallback(() => {
    dirtyRef.current = true
    clearTimer()
    if (composingRef.current) return
    timerRef.current = window.setTimeout(() => {
      void flushSave()
    }, AUTOSAVE_DELAY_MS)
  }, [clearTimer, flushSave])

  // 切离当前 Tab 时立即落盘未保存修改。
  useEffect(() => {
    if (prevActiveRef.current && !active) {
      void flushSave()
    }
    prevActiveRef.current = active
  }, [active, flushSave])

  // 组件卸载时立即落盘未保存修改。
  useEffect(() => {
    return () => {
      clearTimer()
      if (dirtyRef.current) {
        void flushSave()
      }
    }
  }, [clearTimer, flushSave])

  /** 立即更新元数据字段（status / due / schedule / project / target / last_run）。 */
  const patchMeta = useCallback(
    async (patch: {
      status?: "open" | "done"
      due?: string | null
      schedule?: TodoSchedule | null
      project?: string | null
      target?: WorkspaceTarget | null
      last_run?: TodoLastRun | null
    }) => {
      if (readonly) return
      const current = todoRef.current
      if (!current) return
      try {
        const updated = await updatePersonalTodo({
          id: current.id,
          ...patch,
        })
        todoRef.current = updated
        setTodo(updated)
        notifyPersonalTodosChanged({ type: "changed", id: updated.id })
      } catch (cause) {
        toast.error(String((cause as Error)?.message ?? cause))
      }
    },
    [readonly]
  )

  const handleOpenRunTerminal = useCallback(
    async (terminalId: string) => {
      try {
        const descriptor = await getTerminalSession(terminalId)
        openTerminalTab(tabFromDescriptor(descriptor), true)
      } catch (cause) {
        toast.error(String((cause as Error)?.message ?? cause))
      }
    },
    [openTerminalTab]
  )

  const handleStopRun = useCallback(() => {
    const lastRun = todoRef.current?.last_run
    if (!lastRun || lastRun.status !== "running") return
    void patchMeta({
      last_run: {
        ...lastRun,
        status: "failed",
        summary: "stopped",
      },
    })
  }, [patchMeta])

  const handleDelete = useCallback(async () => {
    if (readonly) return
    const current = todoRef.current
    if (!current) return
    clearTimer()
    dirtyRef.current = false
    try {
      await removePersonalTodo({ id: current.id, revision: current.revision })
      notifyPersonalTodosChanged({ type: "removed", id: current.id })
      closeTodoTab(current.id)
    } catch (cause) {
      toast.error(String((cause as Error)?.message ?? cause))
    }
  }, [clearTimer, readonly])

  const today = localDay()
  const tomorrow = offsetDay(today, 1)
  const nextMonday = nextMondayFrom(today)
  const isDone = todo?.status === "done"
  const overdue = Boolean(todo && !isDone && todo.due && todo.due < today)

  const dueLabel = !todo?.due
    ? t("due")
    : todo.due === today
      ? t("dueToday")
      : todo.due === tomorrow
        ? t("tomorrow")
        : todo.due

  const scheduleSummary = formatScheduleSummary(todo?.schedule ?? null, t, {
    today,
    tomorrow,
    agents,
    experts,
    project: todo?.project ?? null,
    target: todo?.target ?? null,
    folders: projectFolders,
  })

  if (error && !todo) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-destructive">
        {error}
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* 顶部文档标题与克制元信息条 */}
      <header className="shrink-0 space-y-2 border-b border-border/50 px-5 pt-4 pb-3">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            role="checkbox"
            aria-checked={isDone}
            aria-label={t("toggleStatus")}
            disabled={readonly || !todo}
            onClick={() => void patchMeta({ status: isDone ? "open" : "done" })}
            className={cn(
              "grid size-4.5 shrink-0 place-items-center rounded-full border-[1.5px] transition-colors",
              isDone
                ? "border-chart-2 bg-chart-2 text-background"
                : "border-muted-foreground/70 hover:border-foreground"
            )}
          >
            {isDone ? (
              <Check aria-hidden="true" className="size-3" strokeWidth={3.5} />
            ) : null}
          </button>

          <input
            type="text"
            value={title}
            aria-label={t("titleLabel")}
            readOnly={readonly}
            onChange={(event) => {
              const next = event.target.value
              setTitle(next)
              draftRef.current.title = next
              scheduleAutosave()
            }}
            onBlur={() => {
              if (!title.trim() && todoRef.current) {
                setTitle(todoRef.current.title)
                draftRef.current.title = todoRef.current.title
              }
              void flushSave()
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.currentTarget.blur()
              }
            }}
            className={cn(
              "min-w-0 flex-1 bg-transparent text-lg font-semibold tracking-tight text-foreground outline-none",
              isDone && "text-muted-foreground line-through"
            )}
          />

          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={readonly || !todo}
            aria-label={t("remove")}
            title={t("remove")}
            onClick={() => void handleDelete()}
            className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
          >
            <Trash2 aria-hidden="true" className="size-3.5" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pl-7">
          {/* 日期选择 Popover */}
          <Popover open={dueOpen} onOpenChange={setDueOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={readonly || !todo}
                aria-label={t("due")}
                className={cn(
                  "h-6 gap-1.5 rounded-md px-2 text-xs font-normal text-muted-foreground hover:bg-muted hover:text-foreground",
                  todo?.due && "bg-muted/60 text-foreground",
                  overdue &&
                    "bg-destructive/10 text-destructive hover:text-destructive"
                )}
              >
                <Calendar aria-hidden="true" className="size-3" />
                <span>{dueLabel}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 gap-3 p-3">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    void patchMeta({ due: today })
                    setDueOpen(false)
                  }}
                  className={cn(
                    "flex-1 rounded-full py-1 text-xs transition-colors",
                    todo?.due === today
                      ? "bg-primary/15 font-medium text-primary"
                      : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                  )}
                >
                  {t("dueToday")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void patchMeta({ due: tomorrow })
                    setDueOpen(false)
                  }}
                  className={cn(
                    "flex-1 rounded-full py-1 text-xs transition-colors",
                    todo?.due === tomorrow
                      ? "bg-primary/15 font-medium text-primary"
                      : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                  )}
                >
                  {t("tomorrow")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void patchMeta({ due: nextMonday })
                    setDueOpen(false)
                  }}
                  className={cn(
                    "flex-1 rounded-full py-1 text-xs transition-colors",
                    todo?.due === nextMonday
                      ? "bg-primary/15 font-medium text-primary"
                      : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                  )}
                >
                  {t("nextMonday")}
                </button>
                {todo?.due ? (
                  <button
                    type="button"
                    aria-label={t("clear")}
                    title={t("clear")}
                    onClick={() => {
                      void patchMeta({ due: null })
                      setDueOpen(false)
                    }}
                    className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <X aria-hidden="true" className="size-3.5" />
                  </button>
                ) : null}
              </div>
              <MiniCalendar
                value={todo?.due ?? null}
                today={today}
                onChange={(ymd) => {
                  void patchMeta({ due: ymd })
                  setDueOpen(false)
                }}
              />
            </PopoverContent>
          </Popover>

          {/* 定时设置 Popover（含目录、全局/项目 ACP 专家、终端 Agent 与执行设备选择） */}
          <SchedulePopover
            schedule={todo?.schedule ?? null}
            project={todo?.project ?? null}
            target={todo?.target ?? null}
            today={today}
            open={scheduleOpen}
            onOpenChange={setScheduleOpen}
            disabled={readonly || !todo}
            summary={scheduleSummary}
            agents={agents}
            experts={experts}
            globalRuntimes={globalRuntimes}
            groupMemberIds={groupMemberIds}
            folders={projectFolders}
            devices={devices}
            localDeviceId={localDeviceId}
            localDeviceName={localDeviceName}
            onChange={(nextSchedule) => {
              void patchMeta({ schedule: nextSchedule })
            }}
            onTargetChange={(nextTarget, compatProject) => {
              void patchMeta({ target: nextTarget, project: compatProject })
            }}
          />

          {/* 上次执行状态轻量展示：可直达终端 Tab，运行中支持手动停止 */}
          {todo?.last_run ? (
            <LastRunBadge
              lastRun={todo.last_run}
              agents={agents}
              experts={experts}
              readonly={readonly}
              onOpenTerminal={handleOpenRunTerminal}
              onStop={handleStopRun}
              t={t}
            />
          ) : null}
        </div>
      </header>

      {/* 主体实时渲染 Markdown 编辑区（CodeMirror + Live Preview） */}
      <div
        className="min-h-0 min-w-0 flex-1 overflow-hidden"
        onBlur={(event) => {
          if (
            !event.currentTarget.contains(event.relatedTarget as Node | null)
          ) {
            void flushSave()
          }
        }}
      >
        <Suspense fallback={viewerFallback}>
          <LazyCodeEditor
            documentId={`todo:${tab.todoId}`}
            value={markdown}
            appearance={{
              fontFamily: editorFontStack,
              fontSize: (editorFontSize * zoomLevel) / 100,
              fontLigatures: editorLigatures,
              wordWrap: true,
            }}
            capabilities={{
              readOnly: readonly,
              search: true,
              lineNumbers: false,
              vim: editorVim,
            }}
            languageExtension={markdownLivePreview ?? []}
            onChange={(next) => {
              setMarkdown(next)
              draftRef.current.markdown = next
              scheduleAutosave()
            }}
            onCompositionChange={(composing) => {
              composingRef.current = composing
              if (!composing && dirtyRef.current) {
                scheduleAutosave()
              }
            }}
            className="h-full min-h-0 min-w-0 max-w-full overflow-hidden"
          />
        </Suspense>
      </div>
    </div>
  )
}

/** 轻量展示上次自动执行状态：带执行者名、点击直达终端 Tab、运行中支持手动停止。 */
function LastRunBadge({
  lastRun,
  agents,
  experts,
  readonly,
  onOpenTerminal,
  onStop,
  t,
}: {
  lastRun: TodoLastRun
  agents: readonly AgentProfileSummary[]
  experts: readonly ExpertEntry[]
  readonly: boolean
  onOpenTerminal: (terminalId: string) => void
  onStop: () => void
  t: ReturnType<typeof useTranslations<"BerthTasks.todo">>
}) {
  const runner = resolveRunnerLabel(
    lastRun.agent_id,
    lastRun.expert,
    lastRun.member,
    agents,
    experts
  )
  const statusLabel =
    lastRun.status === "running"
      ? t("runRunning")
      : lastRun.status === "failed"
        ? lastRun.summary || t("runFailed")
        : lastRun.summary || t("runSuccess")
  const displayText = runner ? `${runner} · ${statusLabel}` : statusLabel
  const titleText = [runner, lastRun.at, lastRun.summary]
    .filter(Boolean)
    .join(" · ")
  const terminalId = lastRun.terminal_id

  const icon =
    lastRun.status === "running" ? (
      <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin" />
    ) : lastRun.status === "failed" ? (
      <AlertCircle aria-hidden="true" className="size-3 shrink-0" />
    ) : (
      <CheckCircle2
        aria-hidden="true"
        className="size-3 shrink-0 text-chart-2"
      />
    )

  const badgeTone =
    lastRun.status === "running"
      ? "text-primary bg-primary/10"
      : lastRun.status === "failed"
        ? "text-destructive bg-destructive/10"
        : "text-muted-foreground bg-muted/50"

  return (
    <span className="inline-flex items-center gap-1">
      {terminalId ? (
        <button
          type="button"
          title={titleText || t("openTerminal")}
          aria-label={t("openTerminal")}
          onClick={() => onOpenTerminal(terminalId)}
          className={cn(
            "inline-flex h-6 max-w-64 items-center gap-1.5 truncate rounded-md px-2 text-xs transition-opacity hover:opacity-80",
            badgeTone
          )}
        >
          {icon}
          <span className="truncate">{displayText}</span>
          <SquareTerminal
            aria-hidden="true"
            className="size-3 shrink-0 opacity-70"
          />
        </button>
      ) : (
        <span
          title={titleText}
          className={cn(
            "inline-flex h-6 max-w-64 items-center gap-1.5 truncate rounded-md px-2 text-xs",
            badgeTone
          )}
        >
          {icon}
          <span className="truncate">{displayText}</span>
        </span>
      )}

      {lastRun.status === "running" && !readonly ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("stopRun")}
          title={t("stopRun")}
          onClick={onStop}
          className="size-6 text-muted-foreground hover:text-destructive"
        >
          <Square aria-hidden="true" className="size-3 fill-current" />
        </Button>
      ) : null}
    </span>
  )
}

/** 定时设置轻量 Popover：时间模式 + 目录（三级回退）+ 全局/项目 ACP 专家 / 终端 Agent + 执行设备选择。 */
function SchedulePopover({
  schedule,
  project,
  target,
  today,
  open,
  onOpenChange,
  disabled,
  summary,
  agents,
  experts,
  globalRuntimes,
  groupMemberIds,
  folders,
  devices,
  localDeviceId,
  localDeviceName,
  onChange,
  onTargetChange,
}: {
  schedule: TodoSchedule | null
  project: string | null
  target: WorkspaceTarget | null
  today: string
  open: boolean
  onOpenChange: (open: boolean) => void
  disabled: boolean
  summary: string | null
  agents: readonly AgentProfileSummary[]
  experts: readonly ExpertEntry[]
  globalRuntimes: readonly ExpertRuntimeEntry[]
  groupMemberIds: readonly string[]
  folders: readonly FolderDetail[]
  devices: readonly ExpertDeviceInfo[]
  localDeviceId: string
  localDeviceName: string
  onChange: (schedule: TodoSchedule | null) => void
  onTargetChange: (
    target: WorkspaceTarget | null,
    compatProject: string | null
  ) => void
}) {
  const t = useTranslations("BerthTasks.todo")
  const activeMode: ScheduleDraftMode =
    schedule && schedule.enabled ? schedule.kind : "off"

  const onceInitial =
    schedule?.kind === "once"
      ? parseOnceAt(schedule.at, today)
      : { date: today, time: "09:00" }
  const dailyInitial =
    schedule?.kind === "daily" ? parseDailyAt(schedule.at) : "09:00"
  const weeklyInitial =
    schedule?.kind === "weekly"
      ? parseWeeklyAt(schedule.at)
      : { weekday: "mon" as WeekdayKey, time: "09:00" }

  const [mode, setMode] = useState<ScheduleDraftMode>(activeMode)
  const [onceDate, setOnceDate] = useState(onceInitial.date)
  const [onceTime, setOnceTime] = useState(onceInitial.time)
  const [dailyTime, setDailyTime] = useState(dailyInitial)
  const [weekday, setWeekday] = useState<WeekdayKey>(weeklyInitial.weekday)
  const [weeklyTime, setWeeklyTime] = useState(weeklyInitial.time)
  const [agentId, setAgentId] = useState<string>(schedule?.agent_id ?? "")
  const [expertId, setExpertId] = useState<string>(schedule?.expert ?? "")
  const [memberId, setMemberId] = useState<string>(schedule?.member ?? "")
  const [deviceId, setDeviceId] = useState<string>(
    schedule?.device_id ?? localDeviceId ?? ""
  )

  // 打开 Popover 时从当前 schedule 同步本地草稿。
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setMode(schedule && schedule.enabled ? schedule.kind : "off")
      if (schedule?.kind === "once") {
        const parsed = parseOnceAt(schedule.at, today)
        setOnceDate(parsed.date)
        setOnceTime(parsed.time)
      } else {
        setOnceDate(today)
        setOnceTime("09:00")
      }
      if (schedule?.kind === "daily") {
        setDailyTime(parseDailyAt(schedule.at))
      }
      if (schedule?.kind === "weekly") {
        const parsed = parseWeeklyAt(schedule.at)
        setWeekday(parsed.weekday)
        setWeeklyTime(parsed.time)
      }
      setAgentId(schedule?.agent_id ?? "")
      setExpertId(schedule?.expert ?? "")
      setMemberId(schedule?.member ?? "")
      setDeviceId(schedule?.device_id ?? localDeviceId ?? "")
    }
    onOpenChange(nextOpen)
  }

  const commit = (
    nextMode: ScheduleDraftMode,
    values?: {
      onceDate?: string
      onceTime?: string
      dailyTime?: string
      weekday?: WeekdayKey
      weeklyTime?: string
      agentId?: string
      expertId?: string
      memberId?: string
      deviceId?: string
    }
  ) => {
    if (nextMode === "off") {
      onChange(null)
      return
    }
    const nextMemberId =
      (values?.memberId !== undefined ? values.memberId : memberId) || null
    const nextAgentId =
      (values?.agentId !== undefined ? values.agentId : agentId) || null
    const nextExpertId =
      (values?.expertId !== undefined ? values.expertId : expertId) || null
    const resolvedDeviceId =
      (values?.deviceId !== undefined ? values.deviceId : deviceId) ||
      localDeviceId ||
      null
    const resolvedDeviceName = resolvedDeviceId
      ? (devices.find((d) => d.id === resolvedDeviceId)?.name ??
        (resolvedDeviceId === localDeviceId
          ? localDeviceName
          : schedule?.device_name) ??
        null)
      : null
    const devicePatch = resolvedDeviceId
      ? {
          device_id: resolvedDeviceId,
          ...(resolvedDeviceName ? { device_name: resolvedDeviceName } : {}),
        }
      : {}
    const runnerPatch = nextMemberId
      ? {
          member: nextMemberId,
          ...(schedule?.mode ? { mode: schedule.mode } : {}),
          ...devicePatch,
        }
      : {
          ...(nextAgentId ? { agent_id: nextAgentId } : {}),
          ...(nextExpertId ? { expert: nextExpertId } : {}),
          ...(schedule?.mode ? { mode: schedule.mode } : {}),
          ...devicePatch,
        }

    if (nextMode === "once") {
      const d = values?.onceDate ?? onceDate
      const tm = values?.onceTime ?? onceTime
      if (!d) return
      onChange({
        kind: "once",
        at: `${d} ${tm || "09:00"}`,
        enabled: true,
        ...runnerPatch,
      })
      return
    }
    if (nextMode === "daily") {
      const tm = values?.dailyTime ?? dailyTime
      onChange({
        kind: "daily",
        at: tm || "09:00",
        enabled: true,
        ...runnerPatch,
      })
      return
    }
    if (nextMode === "weekly") {
      const wd = values?.weekday ?? weekday
      const tm = values?.weeklyTime ?? weeklyTime
      onChange({
        kind: "weekly",
        at: `${wd} ${tm || "09:00"}`,
        enabled: true,
        ...runnerPatch,
      })
      return
    }
    if (nextMode === "cron" && schedule?.kind === "cron") {
      onChange({
        kind: "cron",
        at: schedule.at,
        enabled: true,
        ...runnerPatch,
      })
    }
  }

  const modes: Array<{
    id: Exclude<ScheduleDraftMode, "cron">
    label: string
  }> = [
    { id: "off", label: t("scheduleOff") },
    { id: "once", label: t("scheduleOnce") },
    { id: "daily", label: t("scheduleDaily") },
    { id: "weekly", label: t("scheduleWeekly") },
  ]

  const defaultAgentLabel = agents[0]?.name
    ? `${t("defaultAgent")} (${agents[0].name})`
    : t("defaultAgent")

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={t("schedule")}
          className={cn(
            "h-6 gap-1.5 rounded-md px-2 text-xs font-normal text-muted-foreground hover:bg-muted hover:text-foreground",
            summary && "bg-muted/60 text-foreground"
          )}
        >
          <Clock aria-hidden="true" className="size-3" />
          <span>{summary ?? t("schedule")}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-68 gap-3 p-3">
        <div className="grid grid-cols-4 gap-0.5 rounded-xl bg-muted/70 p-0.5">
          {modes.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setMode(item.id)
                commit(item.id)
              }}
              className={cn(
                "rounded-lg px-1.5 py-1 text-xs transition-colors",
                mode === item.id
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {item.label}
            </button>
          ))}
        </div>

        {mode === "once" ? (
          <div className="space-y-3">
            <MiniCalendar
              value={onceDate}
              today={today}
              onChange={(next) => {
                setOnceDate(next)
                commit("once", { onceDate: next })
              }}
            />
            <TimeInput
              value={onceTime}
              onChange={(next) => {
                setOnceTime(next)
                commit("once", { onceTime: next })
              }}
            />
          </div>
        ) : null}

        {mode === "daily" ? (
          <TimeInput
            value={dailyTime}
            onChange={(next) => {
              setDailyTime(next)
              commit("daily", { dailyTime: next })
            }}
          />
        ) : null}

        {mode === "weekly" ? (
          <div className="space-y-3">
            <div className="grid grid-cols-7 gap-1">
              {WEEKDAY_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={weekday === key}
                  onClick={() => {
                    setWeekday(key)
                    commit("weekly", { weekday: key })
                  }}
                  className={cn(
                    "mx-auto grid size-7 place-items-center rounded-full text-xs transition-colors",
                    weekday === key
                      ? "bg-primary font-semibold text-primary-foreground shadow-xs"
                      : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                  )}
                >
                  {t(`weekdaysShort.${key}`)}
                </button>
              ))}
            </div>
            <TimeInput
              value={weeklyTime}
              onChange={(next) => {
                setWeeklyTime(next)
                commit("weekly", { weeklyTime: next })
              }}
            />
          </div>
        ) : null}

        {mode === "cron" && schedule ? (
          <div className="rounded-xl border border-border/70 bg-muted/35 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
            {schedule.at}
          </div>
        ) : null}

        {/* 目录（三级回退）+ 全局/项目 ACP 专家 / 终端 Agent + 执行设备选择 */}
        {mode !== "off" ? (
          <div className="space-y-2 border-t border-border/50 pt-2.5">
            {(() => {
              // 计算「跟随默认」时的实际解析目标展示名
              const selectedRuntime = memberId
                ? globalRuntimes.find((e) => e.id === memberId)
                : null
              const inheritedTargetLabel =
                resolveTargetLabel(
                  selectedRuntime?.config?.defaultTarget,
                  null,
                  folders,
                  t("globalDefaultDirectory")
                ) ?? t("globalDefaultDirectory")
              const followDefaultLabel = `${t("followDefault")} (${inheritedTargetLabel})`

              const currentDirValue = target
                ? target.kind === "globalDefault"
                  ? "__global_default__"
                  : target.kind === "project"
                    ? `project:${target.name}`
                    : `local:${target.path}`
                : project
                  ? (() => {
                      const matched = folders.find((f) => f.path === project)
                      return matched
                        ? `project:${matched.name}`
                        : `local:${project}`
                    })()
                  : "__follow_default__"

              return (
                <div className="flex items-center gap-2 text-xs">
                  <span className="w-12 shrink-0 text-muted-foreground">
                    {t("directory")}
                  </span>
                  <Select
                    value={currentDirValue}
                    onValueChange={(val) => {
                      if (val === "__follow_default__") {
                        onTargetChange(null, null)
                      } else if (val === "__global_default__") {
                        onTargetChange({ kind: "globalDefault" }, null)
                      } else if (val.startsWith("project:")) {
                        const name = val.slice("project:".length)
                        const matched = folders.find((f) => f.name === name)
                        onTargetChange(
                          { kind: "project", name },
                          matched?.path ?? null
                        )
                      } else if (val.startsWith("local:")) {
                        const path = val.slice("local:".length)
                        onTargetChange({ kind: "localPath", path }, path)
                      }
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label={t("directory")}
                      className="h-7 min-w-0 flex-1 rounded-lg px-2.5 text-xs"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper" align="start">
                      <SelectItem
                        value="__follow_default__"
                        className="text-xs"
                      >
                        {followDefaultLabel}
                      </SelectItem>
                      <SelectItem
                        value="__global_default__"
                        className="text-xs"
                      >
                        {t("globalDefaultDirectory")}
                      </SelectItem>
                      {folders.map((folder) => (
                        <SelectItem
                          key={folder.path}
                          value={`project:${folder.name}`}
                          className="text-xs"
                        >
                          {folder.name}
                        </SelectItem>
                      ))}
                      {currentDirValue.startsWith("local:") ? (
                        <SelectItem value={currentDirValue} className="text-xs">
                          {resolveProjectLabel(
                            currentDirValue.slice("local:".length),
                            folders
                          )}
                        </SelectItem>
                      ) : null}
                    </SelectContent>
                  </Select>
                </div>
              )
            })()}

            <div className="flex items-center gap-2 text-xs">
              <span className="w-12 shrink-0 text-muted-foreground">
                {t("runner")}
              </span>
              <Select
                value={
                  memberId
                    ? `member:${memberId}`
                    : agentId
                      ? `agent:${agentId}`
                      : "__default__"
                }
                onValueChange={(val) => {
                  if (val.startsWith("member:")) {
                    const nextMember = val.slice("member:".length)
                    setMemberId(nextMember)
                    setAgentId("")
                    setExpertId("")
                    commit(mode, {
                      memberId: nextMember,
                      agentId: "",
                      expertId: "",
                    })
                  } else {
                    const nextAgent = val.startsWith("agent:")
                      ? val.slice("agent:".length)
                      : ""
                    setMemberId("")
                    setAgentId(nextAgent)
                    commit(mode, { memberId: "", agentId: nextAgent })
                  }
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={t("runner")}
                  className="h-7 min-w-0 flex-1 rounded-lg px-2.5 text-xs"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper" align="start">
                  {groupMemberIds.length > 0 || memberId ? (
                    <>
                      <SelectGroup>
                        <SelectLabel className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                          {t("groupMembers")}
                        </SelectLabel>
                        {groupMemberIds.map((id) => (
                          <SelectItem
                            key={id}
                            value={`member:${id}`}
                            className="text-xs"
                          >
                            {experts.find((entry) => entry.id === id)?.expert
                              .name || id}
                          </SelectItem>
                        ))}
                        {memberId && !groupMemberIds.includes(memberId) ? (
                          <SelectItem
                            value={`member:${memberId}`}
                            className="text-xs"
                          >
                            {experts.find((entry) => entry.id === memberId)
                              ?.expert.name || memberId}
                          </SelectItem>
                        ) : null}
                      </SelectGroup>
                      <SelectGroup>
                        <SelectLabel className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                          {t("terminalAgents")}
                        </SelectLabel>
                        <SelectItem value="__default__" className="text-xs">
                          {defaultAgentLabel}
                        </SelectItem>
                        {agents.map((agent) => (
                          <SelectItem
                            key={agent.id}
                            value={`agent:${agent.id}`}
                            className="text-xs"
                          >
                            {agent.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </>
                  ) : (
                    <>
                      <SelectItem value="__default__" className="text-xs">
                        {defaultAgentLabel}
                      </SelectItem>
                      {agents.map((agent) => (
                        <SelectItem
                          key={agent.id}
                          value={`agent:${agent.id}`}
                          className="text-xs"
                        >
                          {agent.name}
                        </SelectItem>
                      ))}
                    </>
                  )}
                </SelectContent>
              </Select>
            </div>

            {!memberId && experts.length > 0 ? (
              <div className="flex items-center gap-2 text-xs">
                <span className="w-12 shrink-0 text-muted-foreground">
                  {t("expert")}
                </span>
                <Select
                  value={expertId || "__none__"}
                  onValueChange={(val) => {
                    const next = val === "__none__" ? "" : val
                    setExpertId(next)
                    commit(mode, { expertId: next })
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={t("expert")}
                    className="h-7 min-w-0 flex-1 rounded-lg px-2.5 text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" align="start">
                    <SelectItem value="__none__" className="text-xs">
                      {t("noExpert")}
                    </SelectItem>
                    {experts.map((entry) => (
                      <SelectItem
                        key={entry.id}
                        value={entry.id}
                        className="text-xs"
                      >
                        {entry.expert.name || entry.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            {devices.length > 0 ? (
              <div className="flex items-center gap-2 text-xs">
                <span className="w-12 shrink-0 text-muted-foreground">
                  {t("device")}
                </span>
                <Select
                  value={deviceId || localDeviceId || devices[0]?.id || ""}
                  onValueChange={(val) => {
                    setDeviceId(val)
                    commit(mode, { deviceId: val })
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={t("device")}
                    className="h-7 min-w-0 flex-1 rounded-lg px-2.5 text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" align="start">
                    {devices.map((device) => (
                      <SelectItem
                        key={device.id}
                        value={device.id}
                        className="text-xs"
                      >
                        {device.isLocal
                          ? `${device.name} (${t("localDevice")})`
                          : device.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

/** 格式化定时配置的简短摘要文本，可选附带执行者（Agent / 专家）与关联目录名。 */
export function formatScheduleSummary(
  schedule: TodoSchedule | null,
  t: ReturnType<typeof useTranslations<"BerthTasks.todo">>,
  options?: {
    today?: string
    tomorrow?: string
    agents?: readonly AgentProfileSummary[]
    experts?: readonly ExpertEntry[]
    project?: string | null
    target?: WorkspaceTarget | null
    folders?: readonly FolderDetail[]
  }
): string | null {
  if (!schedule || !schedule.enabled) return null
  const kind: TodoScheduleKind = schedule.kind
  let timePart: string
  if (kind === "once") {
    const trimmed = schedule.at.trim().replace("T", " ")
    const datePart = trimmed.slice(0, 10)
    const clockPart = trimmed.length >= 16 ? trimmed.slice(11, 16) : ""
    if (options?.today && datePart === options.today) {
      timePart = clockPart ? `${t("dueToday")} ${clockPart}` : t("dueToday")
    } else if (options?.tomorrow && datePart === options.tomorrow) {
      timePart = clockPart ? `${t("tomorrow")} ${clockPart}` : t("tomorrow")
    } else {
      timePart = trimmed.length >= 16 ? trimmed.slice(5, 16) : trimmed
    }
  } else if (kind === "daily") {
    timePart = `${t("scheduleDaily")} ${parseDailyAt(schedule.at)}`
  } else if (kind === "weekly") {
    const { weekday, time } = parseWeeklyAt(schedule.at)
    timePart = `${t(`weekdays.${weekday}`)} ${time}`
  } else {
    timePart = schedule.at
  }

  if (
    !options?.agents &&
    !options?.experts &&
    !options?.project &&
    !options?.target
  ) {
    return timePart
  }

  const runner =
    resolveRunnerLabel(
      schedule.agent_id,
      schedule.expert,
      schedule.member,
      options.agents ?? [],
      options.experts ?? []
    ) ??
    options.agents?.[0]?.name ??
    null

  const projectLabel = resolveTargetLabel(
    options.target,
    options.project,
    options.folders ?? []
  )

  return [timePart, runner, projectLabel]
    .filter((part): part is string => Boolean(part))
    .join(" · ")
}
