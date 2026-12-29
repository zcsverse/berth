"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useLayoutEffect,
} from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Copy,
  Folder,
  Pencil,
  Plus,
  RotateCcw,
  Settings,
  Square,
  Trash2,
  Users,
  X,
} from "lucide-react"
import { Confirmation } from "@/components/ai-elements/confirmation"
import {
  LinkRootContext,
  useOpenLocalPath,
} from "@/components/ai-elements/link-safety"
import { TurnFlow } from "@/components/ai-elements/turn-flow"
import { AgentLaunchShelfContent } from "@/components/layout/sidebar/agent-launch"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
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
import {
  approveGlobalPermission,
  controlGlobalMember,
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
  threadExpertId,
  type GlobalThreadStatus,
  type GlobalThreadSummary,
  type GroupEvent,
  type GroupLogLine,
  type GroupMember,
} from "@/lib/agent/berth-group"
import { GLOBAL_THREADS_TOPIC, useDataReload } from "@/lib/data-watch"
import type {
  ExpertChatWorkspaceTab,
  ThreadWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import { toast } from "@/lib/notify"
import { cn, copyTextToClipboard, randomUUID, isImeKey } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useGlobalExpertRuntimes } from "./expert-runtime-store"
import { agentModelLabel, configModel } from "./group-experts"
import { userMessageBatches } from "./group-model"
import { MemberAvatar, MemberDot } from "./member-avatar"
import { UserMessage } from "./user-message"
import {
  closeThreadTab,
  openExpertTab,
  openThreadTab,
  startExpertThread,
  updateThreadTabTitle,
} from "./thread-workspace-tabs"

/** 没发出去的草稿，按对话留着：换专家、换会话、关标签都不丢（只在这次运行里）。 */
const drafts = new Map<string, string>()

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

const MEMBER_TILE =
  "flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 text-muted-foreground"
const OPTION_ROW =
  "flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-xs hover:bg-accent"

/** 这一轮没答成的几种通知：显示成错误，可以重试。 */
const FAILED = new Set([
  "turn_failed",
  "turn_interrupted",
  "turn_empty",
  "acp_unavailable",
])

/** 进行中的一轮：后端约半秒推一次，这里匀开逐字显示；步骤等前面的话显示完再出现。 */
function LiveTurn({
  text,
  steps,
  onOpenFile,
}: {
  text: string
  steps: readonly GroupLogLine[]
  onOpenFile: (path: string) => void
}) {
  const [shown, setShown] = useState(0)
  useEffect(() => {
    if (shown >= text.length) return
    const timer = window.setTimeout(
      () => setShown(shown + Math.ceil((text.length - shown) / 12)),
      40
    )
    return () => window.clearTimeout(timer)
  }, [shown, text])
  return (
    <TurnFlow
      running
      text={text.slice(0, shown)}
      steps={steps.filter((step) => (step.at ?? 0) <= shown)}
      onOpenFile={onOpenFile}
    />
  )
}

function MessageActions({
  text,
  onRedo,
  onEdit,
}: {
  text: string
  onRedo?: (() => void) | null
  onEdit?: () => void
}) {
  const t = useTranslations("BerthTasks.threads")
  const [copied, setCopied] = useState(false)
  const button =
    "flex size-6 items-center justify-center rounded-md hover:bg-accent hover:text-foreground"
  return (
    <div className="-mx-1.5 -mb-4 flex h-6 gap-0.5 text-muted-foreground opacity-0 group-focus-within/reply:opacity-100 group-hover/reply:opacity-100">
      <button
        type="button"
        aria-label={t("copy")}
        title={t("copy")}
        className={button}
        onMouseLeave={() => setCopied(false)}
        onClick={() => void copyTextToClipboard(text).then(setCopied)}
      >
        {copied ? (
          <Check aria-hidden="true" className="size-3.5" />
        ) : (
          <Copy aria-hidden="true" className="size-3.5" />
        )}
      </button>
      {onEdit ? (
        <button
          type="button"
          aria-label={t("edit")}
          title={t("edit")}
          className={button}
          onClick={onEdit}
        >
          <Pencil aria-hidden="true" className="size-3.5" />
        </button>
      ) : null}
      {onRedo ? (
        <button
          type="button"
          aria-label={t("redo")}
          title={t("redo")}
          className={button}
          onClick={onRedo}
        >
          <RotateCcw aria-hidden="true" className="size-3.5" />
        </button>
      ) : null}
    </div>
  )
}

/** 弹层里的专家列表：选一位。 */
function ExpertOptions({
  options,
  onPick,
}: {
  options: readonly { id: string; name: string }[]
  onPick: (id: string) => void
}) {
  return (
    <div className="max-h-72 overflow-auto">
      {options.map((entry) => (
        <button
          key={entry.id}
          type="button"
          onClick={() => onPick(entry.id)}
          className={OPTION_ROW}
        >
          <MemberAvatar name={entry.id} className="text-muted-foreground" />
          <span className="truncate">{entry.name || entry.id}</span>
        </button>
      ))}
    </div>
  )
}

/**
 * 一条对话。专家对话在辅助面板：标题点开是这位专家的会话历史；换会话、换专家由标签换 `threadName`，
 * 宿主按它重新挂载本组件。群组在阅读区：显示成员、可添加专家，发送前选收件人。
 */
export function GlobalThreadPanel({
  tab,
  visible = true,
}: {
  tab: ThreadWorkspaceTab | ExpertChatWorkspaceTab
  visible?: boolean
}) {
  const t = useTranslations("BerthTasks.threads")
  const formatter = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const openLocalPath = useOpenLocalPath()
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

  const activeThreadName = tab.threadName
  const expertId = tab.kind === "expert-chat" ? tab.expertId : null
  const [events, setEvents] = useState<GroupEvent[]>([])
  const [members, setMembers] = useState<GroupMember[]>([])
  const [allThreads, setAllThreads] = useState<GlobalThreadSummary[]>([])
  const [globalDefaultDir, setGlobalDefaultDir] = useState<string>("")
  const [draft, setDraftState] = useState(
    () => drafts.get(activeThreadName) ?? ""
  )
  const setDraft = (text: string) => {
    if (text) drafts.set(activeThreadName, text)
    else drafts.delete(activeThreadName)
    setDraftState(text)
  }
  /** 群组的收件人；没改过为 null，跟上一条消息走。 */
  const [chosenTo, setChosenTo] = useState<string[] | null>(null)
  const [toOpen, setToOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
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

  const inputRef = useRef<HTMLTextAreaElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const flowRef = useRef<HTMLDivElement>(null)
  /** 停在底部时才跟着新内容滚；往上翻着看时不拽回来。 */
  const followRef = useRef(true)
  const cursorRef = useRef(0)
  const inFlightRef = useRef<Promise<void> | null>(null)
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

  // 输入框跟着内容变高，上限由 max-h 管；隐藏时量不到，显示出来再量。
  // 不用 field-sizing：Safari 26 之前不支持
  useLayoutEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.style.height = "auto"
    input.style.height = `${input.scrollHeight}px`
  }, [draft, isVisible])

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

  const readOnce = useCallback(async () => {
    const after = cursorRef.current
    const response = await readGlobalThread(activeThreadName, after)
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
  }, [activeThreadName])

  // 合并同线程并发刷新：在途时再触发则记一次补读，避免请求重叠。
  const load = useCallback(() => {
    if (inFlightRef.current) {
      againRef.current = true
      return inFlightRef.current
    }
    const promise = (async () => {
      do {
        againRef.current = false
        await readOnce()
      } while (againRef.current)
    })().finally(() => {
      inFlightRef.current = null
    })
    inFlightRef.current = promise
    return promise
  }, [readOnce])

  const reloadAll = useCallback(async () => {
    await Promise.all([load(), loadThreadsList()])
  }, [load, loadThreadsList])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void reloadAll()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [reloadAll])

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

  const currentCwd = currentThreadSummary?.cwd ?? null

  const nameOf = (id: string) =>
    runtimeEntries.find((entry) => entry.id === id)?.name || id
  const present = members.filter((member) => member.leftAt == null)
  const presentIds = present.map((member) => member.name)
  const expertName = expertId ? nameOf(expertId) : tab.title
  const expertConfig = runtimeEntries.find(
    (entry) => entry.id === expertId
  )?.config
  // 已经聊过的以这条对话实际在用的为准，改专家设置不影响它
  const expertBody = present
    .find((member) => member.name === expertId)
    ?.bodies.slice(-1)[0]
  const currentAgent = expertBody?.agent ?? expertConfig?.agent ?? ""
  const currentModel = expertBody
    ? (expertBody.model ?? null)
    : configModel(expertConfig)

  // 只列出当前这位专家说过话的会话（按最近活跃倒序）；刚开的只在正看着时列出。
  const expertHistory = useMemo(
    () =>
      allThreads
        .filter(
          (item) =>
            item.name === activeThreadName ||
            (item.updatedAt != null && threadExpertId(item) === expertId)
        )
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    [activeThreadName, allThreads, expertId]
  )
  const title = expertId
    ? (currentThreadSummary?.updatedAt && currentThreadSummary.title) ||
      t("newSession")
    : currentThreadSummary?.title || tab.title

  const batches = useMemo(() => userMessageBatches(events), [events])
  const lastTo = [...batches.values()].pop() ?? []
  const wanted = chosenTo ?? lastTo
  const kept = wanted.filter((id) => presentIds.includes(id))
  const recipients = kept.length > 0 || chosenTo ? kept : presentIds

  const pendingAsks = useMemo(() => pendingPermissions(events), [events])

  useEffect(() => {
    const flow = flowRef.current
    if (!flow || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      if (followRef.current) bottomRef.current?.scrollIntoView({ block: "end" })
    })
    observer.observe(flow)
    return () => observer.disconnect()
  }, [])

  const handleSend = async () => {
    const text = draft.trim()
    if (!text || sending || (!expertId && recipients.length === 0)) return
    setSending(true)
    try {
      const isFirstUserMessage = !events.some(
        (ev) => ev.kind === "message" && ev.author === GROUP_USER
      )
      const response = await postGlobalThread(
        activeThreadName,
        text,
        expertId
          ? { to: expertId }
          : { to: recipients, idempotencyKey: randomUUID() }
      )
      if (!response.ok) {
        toast.error(response.error.message)
        return
      }
      followRef.current = true
      setDraft("")
      setChosenTo(null)
      // 首条用户消息作为会话标题（前 32 字），历史里一眼可读；群名由用户自己起。
      if (expertId && isFirstUserMessage) {
        const autoTitle = text.split("\n")[0].trim().slice(0, 32)
        if (autoTitle) await renameGlobalThread(activeThreadName, autoTitle)
      }
      await reloadAll()
    } finally {
      setSending(false)
    }
  }

  /** 发过的话放回输入框改了再发，作为新消息；没发出去的草稿留着，接在后面。 */
  const editAgain = (text: string, to: string[]) => {
    setDraft(draft.trim() ? `${draft}\n${text}` : text)
    if (!expertId) setChosenTo(to)
    inputRef.current?.focus()
  }

  /** 再问一次这条回答对应的问题；已经问了别的、或正在答时没有。 */
  const redo = (ev: GroupEvent) => {
    const { author } = ev
    const question = events.find(
      (item) => item.seq === ev.reply_to && item.author === GROUP_USER
    )?.text
    if (
      !author ||
      !question ||
      !presentIds.includes(author) ||
      busyMembers.some((member) => member.name === author) ||
      events.some(
        (item) =>
          item.seq > ev.seq && item.author === GROUP_USER && item.to === author
      )
    )
      return null
    return () => {
      void (async () => {
        const response = await postGlobalThread(activeThreadName, question, {
          to: author,
        })
        if (!response.ok) toast.error(response.error.message)
        followRef.current = true
        await reloadAll()
      })()
    }
  }

  const handleStop = async () => {
    for (const member of busyMembers) {
      const response = await controlGlobalMember(
        activeThreadName,
        member.name,
        "stop"
      )
      if (!response.ok) toast.error(response.error.message)
    }
    await reloadAll()
  }

  const changeMember = async (id: string, action: "join" | "leave") => {
    const response = await controlGlobalMember(activeThreadName, id, action)
    if (!response.ok) toast.error(response.error.message)
    await reloadAll()
  }

  const handleNewThread = async () => {
    if (creatingNew || !expertId) return
    setCreatingNew(true)
    try {
      await startExpertThread(expertId)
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
    drafts.delete(item.name)
    if (item.name === activeThreadName) {
      const next = expertHistory.find((other) => other.name !== item.name)
      if (next) openThreadTab(next.name, next.title, expertId)
      else closeThreadTab(item.name)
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
    await reloadAll()
  }

  const effectiveCwdValue = useMemo(() => {
    if (!currentCwd || currentCwd === globalDefaultDir) {
      return "__global_default__"
    }
    return currentCwd
  }, [currentCwd, globalDefaultDir])

  const effectiveModelAgent = modelAgentId || currentAgent

  const displayEvents = useMemo(
    () =>
      events.filter(
        (ev) =>
          (ev.kind === "message" &&
            // 发给多人时每人一条，只显示第一条
            (ev.author !== GROUP_USER || batches.has(ev.seq))) ||
          (ev.kind === "system" && ev.event === "group_cwd")
      ),
    [batches, events]
  )

  const authorLine = (id: string) => {
    const member = members.find((item) => item.name === id)
    const entry = runtimeEntries.find((item) => item.id === id)
    return (
      <div className="flex items-center gap-2 text-xs font-medium">
        <span className={MEMBER_TILE}>
          <MemberAvatar name={id} className="size-3.5" />
        </span>
        {entry?.name || (member ? memberLabel(member) : id)}
      </div>
    )
  }

  return (
    <div
      data-global-thread={activeThreadName}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <header className="flex h-10 shrink-0 items-center gap-1 border-b border-border/60 px-3">
        {expertId ? (
          <Popover
            open={historyOpen}
            onOpenChange={(open) => {
              setHistoryOpen(open)
              if (open) void loadThreadsList()
            }}
          >
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label={t("history")}
                title={title}
                className="flex h-7 min-w-0 items-center gap-1 rounded-md px-1.5 text-[13px] font-medium hover:bg-accent"
              >
                <span className="truncate">{title}</span>
                <ChevronDown
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
              </button>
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
                                  !isImeKey(event)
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
                                setHistoryOpen(false)
                                openThreadTab(item.name, item.title, expertId)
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
        ) : (
          <span className="min-w-0 truncate px-1.5 text-[13px] font-medium">
            {title}
          </span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {expertId ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={creatingNew}
                aria-label={t("newSession")}
                title={t("newSession")}
                onClick={() => void handleNewThread()}
                className="size-7 text-muted-foreground hover:text-foreground"
              >
                <Plus aria-hidden="true" className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("configureExpert")}
                title={t("configureExpert")}
                onClick={() => openExpertTab(expertId, expertName)}
                className="size-7 text-muted-foreground hover:text-foreground"
              >
                <Settings aria-hidden="true" className="size-3.5" />
              </Button>
            </>
          ) : (
            <>
              {present.map((member) => (
                <DropdownMenu key={member.name}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={nameOf(member.name)}
                      title={nameOf(member.name)}
                      className={MEMBER_TILE}
                    >
                      <MemberAvatar name={member.name} className="size-3.5" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onSelect={() =>
                        openExpertTab(member.name, nameOf(member.name))
                      }
                    >
                      <Settings className="mr-1.5 size-3.5" />
                      {t("configureExpert")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="text-destructive"
                      onSelect={() => void changeMember(member.name, "leave")}
                    >
                      <X className="mr-1.5 size-3.5" />
                      {t("removeMember")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ))}
              <Popover open={addOpen} onOpenChange={setAddOpen}>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="ml-1 h-7 gap-1 px-2 text-xs"
                  >
                    <Plus aria-hidden="true" className="size-3.5" />
                    {t("addExpert")}
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-60 p-1.5">
                  <ExpertOptions
                    options={runtimeEntries.filter(
                      (entry) => !presentIds.includes(entry.id)
                    )}
                    onPick={(id) => {
                      setAddOpen(false)
                      void changeMember(id, "join")
                    }}
                  />
                </PopoverContent>
              </Popover>
            </>
          )}
        </div>
      </header>

      <div
        className="min-h-0 flex-1 overflow-auto px-4 py-4"
        onScroll={({ currentTarget: box }) => {
          followRef.current =
            box.scrollHeight - box.scrollTop - box.clientHeight < 40
        }}
      >
        <div
          ref={flowRef}
          // 右侧面板整块不可选字，对话内容要能选
          className="mx-auto flex w-full max-w-3xl flex-col gap-6 select-text"
        >
          {error ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          {expertId && events.length === 0 && !error ? (
            <div className="flex flex-col items-center gap-3 pt-24 text-sm font-medium">
              <MemberAvatar
                name={expertId}
                className="size-7 text-muted-foreground"
              />
              {expertName}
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
              const to = batches.get(ev.seq) ?? []
              return (
                <div
                  key={ev.seq}
                  className="group/reply flex flex-col items-end gap-1"
                >
                  {!expertId && to.length > 0 ? (
                    <span className="text-[11px] text-muted-foreground">
                      {t("sentTo", {
                        names:
                          to.length > 1 &&
                          to.length === presentIds.length &&
                          presentIds.every((id) => to.includes(id))
                            ? t("everyone")
                            : to.map(nameOf).join(t("listSeparator")),
                      })}
                    </span>
                  ) : null}
                  <LinkRootContext value={currentCwd}>
                    <UserMessage text={ev.text ?? ""} />
                  </LinkRootContext>
                  <MessageActions
                    text={ev.text ?? ""}
                    onEdit={() => editAgain(ev.text ?? "", to)}
                  />
                </div>
              )
            }

            const again = redo(ev)
            return (
              <div key={ev.seq} className="group/reply space-y-2">
                {!expertId && ev.author ? authorLine(ev.author) : null}
                <LinkRootContext value={ev.root ?? currentCwd}>
                  <TurnFlow
                    text={ev.event ? "" : (ev.text ?? "")}
                    steps={ev.steps ?? []}
                    onOpenFile={(path) =>
                      void openLocalPath(path, { root: ev.root ?? currentCwd })
                    }
                  />
                </LinkRootContext>
                {ev.event && FAILED.has(ev.event) ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/35 px-2.5 py-1.5 text-xs text-destructive">
                    <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">
                      {ev.text}
                    </span>
                    {again ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-xs text-foreground"
                        onClick={again}
                      >
                        {t("retry")}
                      </Button>
                    ) : null}
                    {again && expertId && acpAgents.length > 0 ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-xs text-foreground"
                        onClick={() => setModelPopoverOpen(true)}
                      >
                        {t("switchAgent")}
                      </Button>
                    ) : null}
                  </div>
                ) : ev.event ? (
                  <div className="text-xs text-muted-foreground">{ev.text}</div>
                ) : null}
                {ev.text && !ev.event ? (
                  <MessageActions text={ev.text} onRedo={again} />
                ) : null}
              </div>
            )
          })}

          {/* 正在回答的 */}
          {busyMembers.map((member) => (
            <div key={`live-${member.name}`} className="space-y-2">
              {expertId ? null : authorLine(member.name)}
              <LinkRootContext value={currentCwd}>
                <LiveTurn
                  key={member.log?.ask}
                  text={member.log?.text ?? ""}
                  steps={member.log?.lines ?? []}
                  onOpenFile={(path) =>
                    void openLocalPath(path, { root: currentCwd })
                  }
                />
              </LinkRootContext>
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

      <div className="shrink-0 border-t border-border/60 bg-background px-4 py-3">
        <div className="mx-auto w-full max-w-3xl rounded-xl border border-border/70 bg-muted/20 p-2 focus-within:border-primary/60">
          {!expertId && recipients.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1 px-1.5 pb-1 text-xs">
              <span className="text-muted-foreground">{t("to")}</span>
              {recipients.map((id) => (
                <span
                  key={id}
                  className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5"
                >
                  <MemberAvatar name={id} className="size-3" />
                  {nameOf(id)}
                  <button
                    type="button"
                    aria-label={t("removeRecipient", { name: nameOf(id) })}
                    onClick={() =>
                      setChosenTo(recipients.filter((item) => item !== id))
                    }
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden="true" className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          <textarea
            ref={inputRef}
            rows={2}
            value={draft}
            aria-label={t("composer.inputLabel")}
            placeholder={t("composer.placeholder")}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !isImeKey(event)
              ) {
                event.preventDefault()
                void handleSend()
              }
            }}
            className="max-h-56 min-h-12 w-full resize-none bg-transparent px-1.5 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 border-t border-border/40 pt-1.5">
            {!expertId && present.length > 0 ? (
              <Popover open={toOpen} onOpenChange={setToOpen}>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 gap-1 rounded-md px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
                  >
                    <AtSign aria-hidden="true" className="size-3" />
                    {t("pickRecipients")}
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-56 p-1.5">
                  <ExpertOptions
                    options={present
                      .filter((member) => !recipients.includes(member.name))
                      .map((member) => ({
                        id: member.name,
                        name: nameOf(member.name),
                      }))}
                    onPick={(id) => {
                      setToOpen(false)
                      setChosenTo([...recipients, id])
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setToOpen(false)
                      setChosenTo(presentIds)
                    }}
                    className={OPTION_ROW}
                  >
                    <Users aria-hidden="true" className="size-4 shrink-0" />
                    {t("everyone")}
                  </button>
                </PopoverContent>
              </Popover>
            ) : null}
            {/* 切换目录保留各目录的会话，切回来接着用 */}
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

            {expertId && acpAgents.length > 0 ? (
              <Popover
                open={modelPopoverOpen}
                onOpenChange={(open) => {
                  setModelAgentId("")
                  setModelPopoverOpen(open)
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={t("composer.model")}
                    className="h-6 max-w-56 gap-1 rounded-md px-2 text-xs font-normal text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <span className="truncate">
                      {agentModelLabel(agents, currentAgent, currentModel) ||
                        t("composer.model")}
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className="size-3 shrink-0 opacity-70"
                    />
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
                      expert={expertId}
                      onClose={() => {
                        setModelPopoverOpen(false)
                        void reloadAll()
                      }}
                      launchLabel={t("composer.applyModel")}
                      launch={async (choice) => {
                        const res = await setGlobalMemberSettings(
                          activeThreadName,
                          expertId,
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
              ) : null}
              {/* 正在答时发的排在后面，答完这条再答 */}
              <Button
                type="button"
                size="icon"
                aria-label={t("composer.send")}
                title={t("composer.send")}
                disabled={
                  !draft.trim() ||
                  sending ||
                  (!expertId && recipients.length === 0)
                }
                onClick={() => void handleSend()}
                className="size-7 rounded-lg"
              >
                <ArrowUp aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
