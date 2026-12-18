"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import {
  ArrowUp,
  ChevronDown,
  Folder,
  History,
  Pencil,
  Plus,
  Settings,
  SlidersHorizontal,
  Square,
  Trash2,
} from "lucide-react"
import { Confirmation } from "@/components/ai-elements/confirmation"
import { MessageResponse } from "@/components/ai-elements/message"
import { StepGroup } from "@/components/ai-elements/step-group"
import { AgentLaunchShelfContent } from "@/components/layout/sidebar/agent-launch"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useAgentProfiles } from "@/hooks/use-agent-profiles"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import {
  approveGlobalPermission,
  controlGlobalMember,
  createGlobalThread,
  deleteGlobalThread,
  getGlobalDefaultDir,
  GROUP_USER,
  listGlobalThreads,
  memberLabel,
  mergeGroupEvents,
  pendingPermissions,
  postGlobalThread,
  readGlobalThread,
  renameGlobalThread,
  setGlobalMemberSettings,
  setGlobalThreadCwd,
  type GlobalThreadStatus,
  type GlobalThreadSummary,
  type GroupEvent,
  type GroupMember,
} from "@/lib/agent/berth-group"
import { GLOBAL_THREADS_TOPIC, useDataReload } from "@/lib/data-watch"
import type { ThreadWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useGlobalExpertRuntimes } from "./group-experts"
import { MemberDot } from "./group-members"
import { MemberAvatar } from "./group-timeline"
import {
  buildExpertThreadName,
  closeThreadTab,
  expertIdFromThreadName,
  openExpertTab,
  openThreadTab,
  updateThreadTabTitle,
} from "./thread-workspace-tabs"

function pathBasename(path: string, globalDefaultDir?: string): string {
  if (globalDefaultDir && path === globalDefaultDir) return "~/"
  const trimmed = path.replace(/[\\/]+$/, "")
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

function statusDot(status: GlobalThreadStatus) {
  if (status === "running") return "working" as const
  if (status === "permission" || status === "error") return "attention" as const
  return null
}

/**
 * 专家工作区主视图（T3 Code / Orca 极简三段式布局）：
 * 1. 顶栏：专家头像 + 名称 + `[ 会话历史 ▾ ]`（仅列当前专家的会话，支持切换/重命名/删除）+ `[ + 新会话 ]` + `[ ⚙ 配置 ]`；
 * 2. 消息流：`MessageResponse` 正文 Markdown 突出 + `StepGroup` 默认折叠 + `group_cwd` 细分隔线 + 底部 `Confirmation` 内联审批；
 * 3. 输入框底栏：`[ 目录 ▾ ]` + `[ 模型 ▾ ]` + `[ 停止 / 发送 ]`。
 */
export function GlobalThreadPanel({
  tab,
  visible = true,
}: {
  tab: ThreadWorkspaceTab
  visible?: boolean
}) {
  const t = useTranslations("BerthTasks.threads")
  const formatter = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const { openFilePreview } = useWorkspaceRuntimeActions()
  const { entries: runtimeEntries } = useGlobalExpertRuntimes()
  const { agents } = useAgentProfiles(0)
  const acpAgents = useMemo(() => agents.filter((a) => a.acp), [agents])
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

  // 支持通过「会话历史」在当前面板内无缝切换至同一专家的其他历史会话。
  const [activeThreadName, setActiveThreadName] = useState(tab.threadName)
  const [events, setEvents] = useState<GroupEvent[]>([])
  const [members, setMembers] = useState<GroupMember[]>([])
  const [allThreads, setAllThreads] = useState<GlobalThreadSummary[]>([])
  const [currentCwd, setCurrentCwd] = useState<string | null>(null)
  const [globalDefaultDir, setGlobalDefaultDir] = useState<string>("")
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [renamingName, setRenamingName] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState("")
  const [creatingNew, setCreatingNew] = useState(false)
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false)
  const [modelAgentId, setModelAgentId] = useState<string>("")
  const [error, setError] = useState<string | null>(null)

  const [docVisible, setDocVisible] = useState(
    () =>
      typeof document === "undefined" || document.visibilityState === "visible"
  )

  const bottomRef = useRef<HTMLDivElement>(null)
  const cursorRef = useRef(0)
  const cursorThreadRef = useRef(activeThreadName)
  const epochRef = useRef(0)
  const inFlightRef = useRef<Promise<void> | null>(null)
  const inFlightEpochRef = useRef(0)
  const againRef = useRef(false)
  const membersSnapshotRef = useRef("")

  useEffect(() => {
    if (typeof document === "undefined") return
    const onVisibilityChange = () => {
      setDocVisible(document.visibilityState === "visible")
    }
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange)
  }, [])

  const isVisible = visible && docVisible

  useEffect(() => {
    let mounted = true
    void getGlobalDefaultDir().then((res) => {
      if (mounted && res.ok) setGlobalDefaultDir(res.result.resolved)
    })
    return () => {
      mounted = false
    }
  }, [])

  const loadThreadsList = useCallback(async () => {
    const res = await listGlobalThreads()
    if (res.ok) setAllThreads(res.result.threads)
  }, [])

  const readOnce = useCallback(async (threadName: string, epoch: number) => {
    const after = cursorThreadRef.current === threadName ? cursorRef.current : 0
    const response = await readGlobalThread(threadName, after)
    if (epoch !== epochRef.current) return
    if (!response.ok) {
      setError(response.error.message)
      return
    }
    setError(null)
    const incoming = response.result.events
    const nextMembers = response.result.members

    // 按当前最大 seq / nextAfter 推进增量游标。
    let maxSeq = after
    if (typeof response.result.nextAfter === "number") {
      maxSeq = Math.max(maxSeq, response.result.nextAfter)
    }
    for (const ev of incoming) {
      if (ev.seq > maxSeq) maxSeq = ev.seq
    }
    cursorThreadRef.current = threadName
    cursorRef.current = maxSeq

    if (after === 0) {
      setEvents((prev) =>
        prev.length === 0 && incoming.length === 0 ? prev : incoming
      )
    } else if (incoming.length > 0) {
      setEvents((prev) => {
        const prevBySeq = new Map(prev.map((ev) => [ev.seq, ev]))
        const changed = incoming.some((ev) => {
          const existing = prevBySeq.get(ev.seq)
          return !existing || JSON.stringify(existing) !== JSON.stringify(ev)
        })
        return changed ? mergeGroupEvents(prev, incoming) : prev
      })
    }

    const membersSnapshot = JSON.stringify(nextMembers)
    if (membersSnapshotRef.current !== membersSnapshot) {
      membersSnapshotRef.current = membersSnapshot
      setMembers(nextMembers)
    }

    const lastCwdEvent = [...incoming]
      .reverse()
      .find((ev) => ev.kind === "system" && ev.event === "group_cwd" && ev.cwd)
    const memberCwd = nextMembers
      .flatMap((m) => m.bodies)
      .find((b) => b.cwd)?.cwd
    const nextCwd =
      lastCwdEvent?.cwd ?? (after === 0 ? memberCwd : null) ?? null
    if (nextCwd) setCurrentCwd(nextCwd)
  }, [])

  // 合并同线程并发刷新：在途时再触发则记一次补读，避免请求重叠。
  const load = useCallback(() => {
    const threadName = activeThreadName
    const epoch = epochRef.current
    if (inFlightRef.current && inFlightEpochRef.current === epoch) {
      againRef.current = true
      return inFlightRef.current
    }
    const promise = (async () => {
      do {
        againRef.current = false
        await readOnce(threadName, epoch)
      } while (againRef.current && epoch === epochRef.current)
    })().finally(() => {
      if (inFlightRef.current === promise) {
        inFlightRef.current = null
      }
    })
    inFlightRef.current = promise
    inFlightEpochRef.current = epoch
    return promise
  }, [activeThreadName, readOnce])

  const reloadAll = useCallback(async () => {
    await Promise.all([load(), loadThreadsList()])
  }, [load, loadThreadsList])

  useEffect(() => {
    // 切换活跃会话时重置游标为 0，确保新会话走全量加载并丢弃旧会话在途响应。
    if (cursorThreadRef.current !== activeThreadName) {
      cursorThreadRef.current = activeThreadName
      cursorRef.current = 0
      membersSnapshotRef.current = ""
      epochRef.current += 1
      againRef.current = false
    }
    const timer = window.setTimeout(() => {
      void reloadAll()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [activeThreadName, reloadAll])

  // 隐藏时退订推送，切回可见或页面恢复前台时自动按需增量刷新一次。
  useDataReload(GLOBAL_THREADS_TOPIC, reloadAll, visible)

  const busyMembers = useMemo(
    () => members.filter((member) => Boolean(member.busy)),
    [members]
  )
  const hasBusy = busyMembers.length > 0

  useEffect(() => {
    if (!isVisible || !hasBusy) return
    const timer = window.setInterval(() => {
      void load()
    }, 1500)
    return () => window.clearInterval(timer)
  }, [isVisible, hasBusy, load])

  const currentThreadSummary = useMemo(
    () => allThreads.find((item) => item.name === activeThreadName) ?? null,
    [activeThreadName, allThreads]
  )

  // 解析当前专家 id：Tab 显式归属 > 线程键前缀 > 线程摘要 expert > 历史回复作者 > 成员。
  const activeExpertId = useMemo(() => {
    if (tab.expertId) return tab.expertId
    const fromName = expertIdFromThreadName(activeThreadName)
    if (fromName) return fromName
    if (currentThreadSummary?.expert) return currentThreadSummary.expert
    const lastAuthor = [...events]
      .reverse()
      .find(
        (ev) => ev.kind === "message" && ev.author && ev.author !== GROUP_USER
      )?.author
    if (lastAuthor) return lastAuthor
    if (members[0]?.name) return members[0].name
    return ""
  }, [
    activeThreadName,
    currentThreadSummary?.expert,
    events,
    members,
    tab.expertId,
  ])

  const activeExpertRuntime = useMemo(
    () => runtimeEntries.find((e) => e.id === activeExpertId) ?? null,
    [activeExpertId, runtimeEntries]
  )

  const activeExpertName =
    activeExpertRuntime?.name || activeExpertId || tab.title

  // 只列出当前这位专家自己的会话历史（按最近活跃倒序）。
  const expertHistory = useMemo(() => {
    if (!activeExpertId) return []
    return allThreads
      .filter(
        (item) =>
          item.expert === activeExpertId ||
          expertIdFromThreadName(item.name) === activeExpertId ||
          item.name === activeThreadName
      )
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }, [activeExpertId, activeThreadName, allThreads])

  const pendingAsks = useMemo(() => pendingPermissions(events), [events])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" })
  }, [events.length, pendingAsks.length, busyMembers.length])

  const handleOpenFile = useCallback(
    (rawPath: string) => {
      const targetPath =
        rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath)
          ? rawPath
          : currentCwd
            ? `${currentCwd.replace(/[\\/]+$/, "")}/${rawPath}`
            : rawPath
      void openFilePreview(targetPath)
    },
    [currentCwd, openFilePreview]
  )

  const handleSend = async () => {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    try {
      const isFirstUserMessage = !events.some(
        (ev) => ev.kind === "message" && ev.author === GROUP_USER
      )
      const response = await postGlobalThread(activeThreadName, text, {
        to: activeExpertId || undefined,
      })
      if (!response.ok) {
        toast.error(response.error.message)
        return
      }
      setDraft("")
      // 首条用户消息自动作为会话标题（前 32 字），让会话历史一眼可读。
      if (isFirstUserMessage) {
        const autoTitle = text.split("\n")[0].trim().slice(0, 32)
        if (autoTitle) {
          void renameGlobalThread(activeThreadName, autoTitle).then(() => {
            if (activeThreadName === tab.threadName) {
              updateThreadTabTitle(activeThreadName, autoTitle)
            }
          })
        }
      }
      await reloadAll()
    } finally {
      setSending(false)
    }
  }

  const handleStop = async () => {
    const target = busyMembers[0]?.name ?? activeExpertId
    if (!target) return
    const response = await controlGlobalMember(activeThreadName, target, "stop")
    if (!response.ok) toast.error(response.error.message)
    await reloadAll()
  }

  const handleNewThreadTab = async () => {
    if (creatingNew) return
    setCreatingNew(true)
    try {
      const name = activeExpertId
        ? buildExpertThreadName(activeExpertId)
        : `thread-${Date.now().toString(36)}`
      const initialCwd =
        currentCwd && currentCwd !== globalDefaultDir ? currentCwd : undefined
      const response = await createGlobalThread(
        name,
        activeExpertName,
        initialCwd
      )
      if (!response.ok) {
        toast.error(response.error.message)
        return
      }
      openThreadTab(
        response.result.name,
        response.result.title || activeExpertName,
        activeExpertId || null
      )
      await loadThreadsList()
    } finally {
      setCreatingNew(false)
    }
  }

  const commitHistoryRename = async (item: GlobalThreadSummary) => {
    const nextTitle = renameDraft.trim()
    setRenamingName(null)
    if (!nextTitle || nextTitle === (item.title || item.name)) return
    const res = await renameGlobalThread(item.name, nextTitle)
    if (!res.ok) {
      toast.error(res.error.message)
      return
    }
    updateThreadTabTitle(item.name, nextTitle)
    await loadThreadsList()
  }

  const handleDeleteHistory = async (item: GlobalThreadSummary) => {
    const res = await deleteGlobalThread(item.name)
    if (!res.ok) {
      toast.error(res.error.message)
      return
    }
    closeThreadTab(item.name)
    if (item.name === activeThreadName) {
      const remaining = expertHistory.find((other) => other.name !== item.name)
      if (remaining) {
        setActiveThreadName(remaining.name)
      }
    }
    await loadThreadsList()
  }

  const handleCwdChange = async (value: string) => {
    const nextCwd = value === "__global_default__" ? null : value
    const response = await setGlobalThreadCwd(activeThreadName, nextCwd)
    if (!response.ok) {
      toast.error(response.error.message)
      return
    }
    setCurrentCwd(response.result.cwd ?? nextCwd)
    await reloadAll()
  }

  const effectiveCwdValue = useMemo(() => {
    if (!currentCwd || currentCwd === globalDefaultDir) {
      return "__global_default__"
    }
    return currentCwd
  }, [currentCwd, globalDefaultDir])

  const effectiveModelAgent =
    modelAgentId || activeExpertRuntime?.config?.agent || acpAgents[0]?.id || ""

  const activeModelSummary =
    activeExpertRuntime?.config?.model ||
    activeExpertRuntime?.config?.agent ||
    t("composer.model")

  const displayEvents = useMemo(
    () =>
      events.filter(
        (ev) =>
          ev.kind === "message" ||
          (ev.kind === "system" && ev.event === "group_cwd")
      ),
    [events]
  )

  return (
    <div
      data-global-thread={activeThreadName}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      {/* 顶栏：专家头像 + 名称 + [ 会话历史 ▾ ] + [ + 新会话 ] + [ ⚙ 配置 ] */}
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border/60 px-4">
        <div className="flex min-w-0 items-center gap-2">
          {activeExpertId ? (
            <MemberAvatar
              name={activeExpertId}
              agent={activeExpertRuntime?.config?.agent ?? null}
              className="size-6"
            />
          ) : null}
          <span className="truncate text-sm font-semibold text-foreground">
            {activeExpertName}
          </span>
        </div>

        {/* [ 会话历史 ▾ ]：仅列出当前专家自己的会话历史 */}
        {activeExpertId ? (
          <Popover
            open={historyOpen}
            onOpenChange={(open) => {
              setHistoryOpen(open)
              if (open) void loadThreadsList()
            }}
          >
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t("history")}
                className="h-7 max-w-52 gap-1.5 rounded-md px-2 text-xs font-normal text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <History aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate">
                  {currentThreadSummary?.title || t("history")}
                </span>
                <ChevronDown
                  aria-hidden="true"
                  className="size-3 shrink-0 opacity-70"
                />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80 gap-1 p-1.5">
              <div className="max-h-72 overflow-auto">
                {expertHistory.length > 0 ? (
                  <ul className="space-y-0.5">
                    {expertHistory.map((item) => {
                      const title =
                        item.title || item.lastText?.slice(0, 32) || item.name
                      const isCurrent = item.name === activeThreadName
                      const isRenaming = renamingName === item.name
                      const dot = statusDot(item.status)
                      const dirTag = item.cwd
                        ? pathBasename(item.cwd, globalDefaultDir)
                        : "~/"

                      return (
                        <li
                          key={item.name}
                          className={cn(
                            "group flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-accent/60",
                            isCurrent && "bg-accent text-accent-foreground"
                          )}
                        >
                          {dot ? (
                            <MemberDot
                              status={dot}
                              className="size-2 shrink-0"
                            />
                          ) : (
                            <span className="size-2 shrink-0 rounded-full bg-muted-foreground/30" />
                          )}

                          {isRenaming ? (
                            <input
                              autoFocus
                              type="text"
                              value={renameDraft}
                              aria-label={t("rename")}
                              onChange={(event) =>
                                setRenameDraft(event.target.value)
                              }
                              onBlur={() => void commitHistoryRename(item)}
                              onKeyDown={(event) => {
                                if (event.key === "Escape") {
                                  setRenamingName(null)
                                } else if (
                                  event.key === "Enter" &&
                                  !event.nativeEvent.isComposing
                                ) {
                                  event.preventDefault()
                                  void commitHistoryRename(item)
                                }
                              }}
                              className="h-5 min-w-0 flex-1 rounded bg-background px-1.5 text-xs outline-none ring-1 ring-primary/60"
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setActiveThreadName(item.name)
                                setCurrentCwd(item.cwd)
                                setHistoryOpen(false)
                              }}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="truncate font-medium text-foreground">
                                {title}
                              </div>
                              <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                                <span className="inline-flex items-center gap-0.5 truncate font-mono">
                                  <Folder
                                    aria-hidden="true"
                                    className="size-2.5"
                                  />
                                  {dirTag}
                                </span>
                                {item.updatedAt ? (
                                  <span>
                                    ·{" "}
                                    {formatter.relativeTime(
                                      new Date(item.updatedAt),
                                      now
                                    )}
                                  </span>
                                ) : null}
                              </div>
                            </button>
                          )}

                          {!isRenaming ? (
                            <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                              <button
                                type="button"
                                aria-label={t("rename")}
                                title={t("rename")}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  setRenamingName(item.name)
                                  setRenameDraft(title)
                                }}
                                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                              >
                                <Pencil aria-hidden="true" className="size-3" />
                              </button>
                              <button
                                type="button"
                                aria-label={t("delete")}
                                title={t("delete")}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  void handleDeleteHistory(item)
                                }}
                                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-destructive"
                              >
                                <Trash2 aria-hidden="true" className="size-3" />
                              </button>
                            </div>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                ) : null}
              </div>
            </PopoverContent>
          </Popover>
        ) : null}

        <div className="ml-auto flex items-center gap-1">
          {/* [ + 新会话 ] */}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={creatingNew}
            aria-label={t("newSession")}
            onClick={() => void handleNewThreadTab()}
            className="h-7 gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Plus aria-hidden="true" className="size-3.5" />
            <span>{t("newSession")}</span>
          </Button>

          {/* [ ⚙ 配置 ] */}
          {activeExpertId ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("configureExpert")}
              title={t("configureExpert")}
              onClick={() => openExpertTab(activeExpertId, activeExpertName)}
              className="size-7 text-muted-foreground hover:text-foreground"
            >
              <Settings aria-hidden="true" className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </header>

      {/* 主消息流（T3 Code 极简单列居中） */}
      <div className="min-h-0 flex-1 overflow-auto px-4 py-4">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          {error ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          {displayEvents.map((ev) => {
            if (ev.kind === "system" && ev.event === "group_cwd") {
              const dirName = ev.cwd
                ? pathBasename(ev.cwd, globalDefaultDir)
                : t("composer.globalDefault")
              return (
                <div
                  key={ev.seq}
                  data-thread-cwd-divider
                  className="flex items-center gap-3 py-1 text-[11px] text-muted-foreground"
                >
                  <div className="h-px flex-1 bg-border/60" />
                  <span className="inline-flex items-center gap-1 font-mono">
                    <Folder aria-hidden="true" className="size-3" />
                    {dirName}
                  </span>
                  <div className="h-px flex-1 bg-border/60" />
                </div>
              )
            }

            const isUser = ev.author === GROUP_USER
            if (isUser) {
              return (
                <div key={ev.seq} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl bg-muted px-3.5 py-2 text-sm whitespace-pre-wrap text-foreground">
                    {ev.text}
                  </div>
                </div>
              )
            }

            const memberObj = members.find((m) => m.name === ev.author)
            const runtimeObj = runtimeEntries.find((e) => e.id === ev.author)
            const authorName =
              runtimeObj?.name ||
              (memberObj ? memberLabel(memberObj) : ev.author) ||
              ""

            return (
              <div key={ev.seq} className="space-y-2">
                {authorName ? (
                  <div className="text-[11px] font-medium text-muted-foreground">
                    {authorName}
                  </div>
                ) : null}
                {(ev.steps && ev.steps.length > 0) ||
                (ev.files && ev.files.length > 0) ? (
                  <StepGroup
                    steps={ev.steps ?? []}
                    files={ev.files}
                    onOpenFile={handleOpenFile}
                  />
                ) : null}
                {ev.text ? (
                  <div className="text-sm leading-relaxed text-foreground">
                    <MessageResponse>{ev.text}</MessageResponse>
                  </div>
                ) : null}
              </div>
            )
          })}

          {/* 进行中的思考/工具步骤 */}
          {busyMembers.map((member) => (
            <div key={`live-${member.name}`} className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">
                {runtimeEntries.find((e) => e.id === member.name)?.name ||
                  memberLabel(member)}
              </div>
              <StepGroup steps={member.log?.lines ?? []} running />
            </div>
          ))}

          {/* 内联权限审批条（嵌在消息流底部，无弹窗打断） */}
          {pendingAsks.map((ask) => (
            <Confirmation
              key={ask.seq}
              toolName={ask.text || ask.author || t("confirmation.defaultTool")}
              input={ask.input}
              options={ask.options}
              onSelect={async (optionId) => {
                const res = await approveGlobalPermission(
                  activeThreadName,
                  ask.seq,
                  optionId
                )
                if (!res.ok) toast.error(res.error.message)
                await reloadAll()
              }}
            />
          ))}

          <div ref={bottomRef} />
        </div>
      </div>

      {/* 底部输入框与一站式控制底栏：[ 目录 ▾ ] + [ 模型 ▾ ] + [ 停止 / 发送 ] */}
      <div className="shrink-0 border-t border-border/60 bg-background px-4 py-3">
        <div className="mx-auto w-full max-w-3xl rounded-xl border border-border/70 bg-muted/20 p-2 focus-within:border-primary/60">
          <textarea
            rows={2}
            value={draft}
            aria-label={t("composer.inputLabel")}
            placeholder={t("composer.placeholder")}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault()
                void handleSend()
              }
            }}
            className="max-h-40 min-h-12 w-full resize-none bg-transparent px-1.5 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 border-t border-border/40 pt-1.5">
            {/* [ 目录 ▾ ] 热切换（保留 sessionsByCwd 切回续上能力） */}
            <Select
              value={effectiveCwdValue}
              onValueChange={(val) => void handleCwdChange(val)}
            >
              <SelectTrigger
                size="sm"
                aria-label={t("composer.directory")}
                className="h-6 max-w-44 gap-1 rounded-md border-transparent bg-transparent px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Folder aria-hidden="true" className="size-3 shrink-0" />
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectItem value="__global_default__" className="text-xs">
                  {t("composer.globalDefault")}
                </SelectItem>
                {projectFolders.map((folder) => (
                  <SelectItem
                    key={folder.path}
                    value={folder.path}
                    className="text-xs"
                  >
                    {folder.name}
                  </SelectItem>
                ))}
                {currentCwd &&
                currentCwd !== globalDefaultDir &&
                !projectFolders.some((f) => f.path === currentCwd) ? (
                  <SelectItem value={currentCwd} className="text-xs">
                    {pathBasename(currentCwd, globalDefaultDir)}
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>

            {/* [ 模型 ▾ ] 在线切换 */}
            {activeExpertId && acpAgents.length > 0 ? (
              <Popover
                open={modelPopoverOpen}
                onOpenChange={(open) => {
                  if (open) {
                    setModelAgentId(
                      activeExpertRuntime?.config?.agent ??
                        acpAgents[0]?.id ??
                        ""
                    )
                  }
                  setModelPopoverOpen(open)
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={t("composer.model")}
                    className="h-6 max-w-44 gap-1 rounded-md px-2 text-xs font-normal text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <SlidersHorizontal
                      aria-hidden="true"
                      className="size-3 shrink-0"
                    />
                    <span className="truncate">{activeModelSummary}</span>
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-80 space-y-2.5 p-3">
                  <Select
                    value={effectiveModelAgent}
                    onValueChange={setModelAgentId}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label={t("composer.model")}
                      className="h-7 w-full rounded-md px-2 text-xs"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper" align="start">
                      {acpAgents.map((agent) => (
                        <SelectItem
                          key={agent.id}
                          value={agent.id}
                          className="text-xs"
                        >
                          {agent.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {effectiveModelAgent ? (
                    <AgentLaunchShelfContent
                      key={effectiveModelAgent}
                      agentId={effectiveModelAgent}
                      workingDirectory={currentCwd || globalDefaultDir || "/"}
                      expert={activeExpertId}
                      onClose={() => {
                        setModelPopoverOpen(false)
                        void reloadAll()
                      }}
                      launchLabel={t("composer.applyModel")}
                      launch={async (choice) => {
                        const res = await setGlobalMemberSettings(
                          activeThreadName,
                          activeExpertId,
                          {
                            agent: effectiveModelAgent,
                            inputs: choice.agentLaunchInputs,
                            provider: choice.providerId,
                            model: choice.modelId,
                          }
                        )
                        if (!res.ok) throw new Error(res.error.message)
                      }}
                    />
                  ) : null}
                </PopoverContent>
              </Popover>
            ) : null}

            <div className="ml-auto flex items-center gap-1">
              {/* [ 停止 / 发送 ] */}
              {hasBusy ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="icon"
                  aria-label={t("composer.stop")}
                  title={t("composer.stop")}
                  onClick={() => void handleStop()}
                  className="size-7 rounded-lg"
                >
                  <Square aria-hidden="true" className="size-3 fill-current" />
                </Button>
              ) : (
                <Button
                  type="button"
                  size="icon"
                  aria-label={t("composer.send")}
                  title={t("composer.send")}
                  disabled={!draft.trim() || sending}
                  onClick={() => void handleSend()}
                  className="size-7 rounded-lg"
                >
                  <ArrowUp aria-hidden="true" className="size-3.5" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
