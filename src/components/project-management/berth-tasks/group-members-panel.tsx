"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { Ellipsis, Folder, Pencil, Plus, Square, Trash2 } from "lucide-react"
import { RemoteDeviceVersionNotice } from "@/components/devices/remote-device-version-notice"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
  SidebarHeaderTabs,
} from "@/components/layout/sidebar/sidebar-header"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { findAgentProfile, useAgentProfiles } from "@/hooks/use-agent-profiles"
import {
  controlGlobalMember,
  createGlobalThread,
  deleteGlobalThread,
  listGlobalThreads,
  renameGlobalThread,
  type ExpertRuntimeEntry,
  type GlobalThreadStatus,
  type GlobalThreadSummary,
} from "@/lib/agent/berth-group"
import { GLOBAL_THREADS_TOPIC, useDataReload } from "@/lib/data-watch"
import { buildThreadTabId } from "@/lib/files/file-workspace-tab"
import { toast } from "@/lib/notify"
import { deviceOf } from "@/lib/transport/device"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { RuntimeSourceBadge } from "../group/expert-settings"
import {
  ExpertNewButton,
  useGlobalExpertRuntimes,
} from "../group/group-experts"
import { MemberDot } from "../group/group-members"
import type { MemberStatus } from "../group/group-model"
import { GroupList } from "../group/group-switcher"
import { GroupDeviceContext, MemberAvatar } from "../group/group-timeline"
import {
  buildExpertThreadName,
  closeThreadTab,
  expertIdFromThreadName,
  openExpertTab,
  openThreadTab,
  updateThreadTabTitle,
} from "../group/thread-workspace-tabs"

type SidebarGroupTab = "experts" | "groups"

function pathBasename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "")
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

/** 判断一条全局线程是否归属指定专家。 */
function isThreadOfExpert(
  thread: GlobalThreadSummary,
  expertId: string
): boolean {
  return (
    thread.expert === expertId ||
    expertIdFromThreadName(thread.name) === expertId
  )
}

/** 将全局线程状态映射为成员状态点类型。 */
function threadStatusToMemberStatus(
  status: GlobalThreadStatus
): MemberStatus | null {
  if (status === "running") return "working"
  if (status === "permission" || status === "error") return "attention"
  return null
}

/** 汇总某位专家在所有专属线程中的最高优先级实时状态。 */
function aggregateExpertStatus(
  threads: readonly GlobalThreadSummary[],
  expertId: string
): {
  status: GlobalThreadStatus
  runningThread: GlobalThreadSummary | null
  latestThread: GlobalThreadSummary | null
} {
  const mine = threads
    .filter((t) => isThreadOfExpert(t, expertId))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const latestThread = mine[0] ?? null
  const permissionThread = mine.find((t) => t.status === "permission")
  if (permissionThread) {
    return { status: "permission", runningThread: null, latestThread }
  }
  const runningThread = mine.find((t) => t.status === "running") ?? null
  if (runningThread) {
    return { status: "running", runningThread, latestThread }
  }
  const errorThread = mine.find((t) => t.status === "error")
  if (errorThread) {
    return { status: "error", runningThread: null, latestThread }
  }
  return { status: "idle", runningThread: null, latestThread }
}

/**
 * 侧栏「专家」Tab（默认视图）：
 * 复用 Berth 原有精致头像、搜索框、文件列表行与行菜单，无项目强依赖；
 * 点击专家直达其最近活跃会话（无则按默认目录自动新建并打开）。
 */
function GlobalExpertsTab({
  threads,
  onReloadThreads,
}: {
  threads: readonly GlobalThreadSummary[]
  onReloadThreads: () => Promise<void>
}) {
  const t = useTranslations("BerthTasks.group.members")
  const tThreads = useTranslations("BerthTasks.threads")
  const tGroup = useTranslations("BerthTasks.group")
  const { entries } = useGlobalExpertRuntimes()
  const { agents } = useAgentProfiles(0)
  const allFolders = useAppWorkspaceStore((state) => state.allFolders)
  const activeFileTabId = useWorkspaceFileStore(
    (state) => state.activeFileTabId
  )
  const activeTab = useWorkspaceFileStore((state) =>
    state.fileTabs.find((tab) => tab.id === state.activeFileTabId)
  )

  const [query, setQuery] = useState("")
  const [openingId, setOpeningId] = useState<string | null>(null)

  const resolveInitialCwd = useCallback(
    (entry: ExpertRuntimeEntry): string | undefined => {
      const dt = entry.config?.defaultTarget
      if (!dt || dt.kind === "globalDefault") return undefined
      if (dt.kind === "localPath" && dt.path) return dt.path
      if (dt.kind === "project") {
        const matched = allFolders.find(
          (f) => f.kind !== "chat" && f.id > 0 && f.name === dt.name
        )
        return matched?.path
      }
      return undefined
    },
    [allFolders]
  )

  const startNewThreadForExpert = useCallback(
    async (entry: ExpertRuntimeEntry) => {
      if (openingId) return
      setOpeningId(entry.id)
      try {
        const name = buildExpertThreadName(entry.id)
        const cwd = resolveInitialCwd(entry)
        const response = await createGlobalThread(
          name,
          entry.name || entry.id,
          cwd
        )
        if (!response.ok) {
          toast.error(response.error.message)
          return
        }
        openThreadTab(
          response.result.name,
          response.result.title || entry.name || entry.id,
          entry.id
        )
        await onReloadThreads()
      } finally {
        setOpeningId(null)
      }
    },
    [onReloadThreads, openingId, resolveInitialCwd]
  )

  const handleClickExpert = useCallback(
    async (entry: ExpertRuntimeEntry) => {
      const { latestThread } = aggregateExpertStatus(threads, entry.id)
      if (latestThread) {
        openThreadTab(
          latestThread.name,
          latestThread.title || entry.name || entry.id,
          entry.id
        )
        return
      }
      await startNewThreadForExpert(entry)
    },
    [startNewThreadForExpert, threads]
  )

  const handleStopExpert = useCallback(
    async (entry: ExpertRuntimeEntry, thread: GlobalThreadSummary) => {
      const res = await controlGlobalMember(thread.name, entry.id, "stop")
      if (!res.ok) toast.error(res.error.message)
      await onReloadThreads()
    },
    [onReloadThreads]
  )

  const subtitleOf = useCallback(
    (entry: ExpertRuntimeEntry) => {
      const cfg = entry.config
      if (!cfg?.agent) return t("noAgent")
      const agentName = findAgentProfile(agents, cfg.agent)?.name ?? cfg.agent
      return [agentName, cfg.model].filter(Boolean).join(" · ")
    },
    [agents, t]
  )

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (!keyword) return entries
    return entries.filter((entry) =>
      `${entry.name} ${entry.id} ${subtitleOf(entry)}`
        .toLowerCase()
        .includes(keyword)
    )
  }, [entries, query, subtitleOf])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SidebarHeaderActions>
        <ExpertNewButton />
      </SidebarHeaderActions>

      {entries.length > 3 || query ? (
        <div className="shrink-0 px-2 pt-2">
          <Input
            aria-label={tGroup("focus.search")}
            placeholder={tGroup("focus.search")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-7 text-xs"
          />
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto px-1.5 py-2">
        {filtered.length > 0 ? (
          <ul className="space-y-0.5">
            {filtered.map((entry) => {
              const { status, runningThread } = aggregateExpertStatus(
                threads,
                entry.id
              )
              const dotStatus = threadStatusToMemberStatus(status)
              const isSelected =
                (activeTab?.kind === "thread" &&
                  (activeTab.expertId === entry.id ||
                    expertIdFromThreadName(activeTab.threadName) ===
                      entry.id)) ||
                activeFileTabId === `expert:${entry.id}`
              const displayName = entry.name || entry.id

              return (
                <li
                  key={entry.id}
                  className={cn(
                    "group flex items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-accent/60",
                    isSelected && "bg-accent text-accent-foreground"
                  )}
                >
                  <button
                    type="button"
                    disabled={openingId === entry.id}
                    onClick={() => void handleClickExpert(entry)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <div className="relative shrink-0">
                      <MemberAvatar
                        name={entry.id}
                        agent={entry.config?.agent ?? null}
                        className="size-7"
                      />
                      {dotStatus ? (
                        <MemberDot
                          status={dotStatus}
                          className="absolute -right-0.5 -bottom-0.5 size-2 ring-2 ring-background"
                        />
                      ) : null}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">
                          {displayName}
                        </span>
                        {entry.source === "local" ? (
                          <RuntimeSourceBadge source="local" />
                        ) : null}
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {subtitleOf(entry)}
                      </div>
                    </div>
                  </button>

                  {runningThread ? (
                    <button
                      type="button"
                      aria-label={tGroup("acp.stop")}
                      title={tGroup("acp.stop")}
                      onClick={() =>
                        void handleStopExpert(entry, runningThread)
                      }
                      className="hidden shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-destructive group-hover:inline-flex"
                    >
                      <Square
                        aria-hidden="true"
                        className="size-3 fill-current"
                      />
                    </button>
                  ) : null}

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        aria-label={tThreads("actions")}
                        className="hidden shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground group-hover:inline-flex"
                      >
                        <Ellipsis aria-hidden="true" className="size-3.5" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onSelect={() => void startNewThreadForExpert(entry)}
                      >
                        {tThreads("newSession")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() => openExpertTab(entry.id, displayName)}
                      >
                        {t("editExpert")}
                      </DropdownMenuItem>
                      {runningThread ? (
                        <DropdownMenuItem
                          className="text-destructive"
                          onSelect={() =>
                            void handleStopExpert(entry, runningThread)
                          }
                        >
                          {tGroup("acp.stop")}
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    </div>
  )
}

/** 无项目时的全局多 Agent 群组列表（不绑死单项目目录，文件列表行样式）。 */
function GlobalGroupsFallbackList({
  threads,
  onReloadThreads,
}: {
  threads: readonly GlobalThreadSummary[]
  onReloadThreads: () => Promise<void>
}) {
  const t = useTranslations("BerthTasks.threads")
  const activeFileTabId = useWorkspaceFileStore((s) => s.activeFileTabId)
  const [creating, setCreating] = useState(false)
  const [renamingName, setRenamingName] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState("")

  // 仅列出非单专家专属的全局多 Agent 群组
  const groups = useMemo(
    () =>
      threads
        .filter((item) => !item.expert && !expertIdFromThreadName(item.name))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    [threads]
  )

  const handleCreate = async () => {
    if (creating) return
    setCreating(true)
    try {
      const id =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? `group-${crypto.randomUUID().slice(0, 8)}`
          : `group-${Date.now().toString(36)}`
      const response = await createGlobalThread(id, t("newGroup"))
      if (!response.ok) {
        toast.error(response.error.message)
        return
      }
      openThreadTab(
        response.result.name,
        response.result.title || t("newGroup"),
        null
      )
      await onReloadThreads()
    } finally {
      setCreating(false)
    }
  }

  const commitRename = async (item: GlobalThreadSummary) => {
    const nextTitle = renameDraft.trim()
    setRenamingName(null)
    if (!nextTitle || nextTitle === (item.title || item.name)) return
    const res = await renameGlobalThread(item.name, nextTitle)
    if (!res.ok) {
      toast.error(res.error.message)
      return
    }
    updateThreadTabTitle(item.name, nextTitle)
    await onReloadThreads()
  }

  const handleDelete = async (item: GlobalThreadSummary) => {
    const res = await deleteGlobalThread(item.name)
    if (!res.ok) {
      toast.error(res.error.message)
      return
    }
    closeThreadTab(item.name)
    await onReloadThreads()
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SidebarHeaderActions>
        <SidebarHeaderButton
          icon={Plus}
          label={t("newGroup")}
          disabled={creating}
          onClick={() => void handleCreate()}
        />
      </SidebarHeaderActions>

      <div className="min-h-0 flex-1 overflow-auto px-1.5 py-2">
        {groups.length > 0 ? (
          <ul className="space-y-px">
            {groups.map((item) => {
              const title = item.title || item.name
              const selected = activeFileTabId === buildThreadTabId(item.name)
              const isRenaming = renamingName === item.name
              const dotStatus = threadStatusToMemberStatus(item.status)

              return (
                <li
                  key={item.name}
                  className={cn(
                    "group flex min-h-7 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-accent/60",
                    selected && "bg-accent text-accent-foreground"
                  )}
                >
                  {dotStatus ? (
                    <MemberDot status={dotStatus} className="size-2 shrink-0" />
                  ) : (
                    <span className="size-2 shrink-0 rounded-full bg-muted-foreground/30" />
                  )}

                  {isRenaming ? (
                    <input
                      autoFocus
                      type="text"
                      value={renameDraft}
                      aria-label={t("rename")}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onBlur={() => void commitRename(item)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          setRenamingName(null)
                        } else if (
                          event.key === "Enter" &&
                          !event.nativeEvent.isComposing
                        ) {
                          event.preventDefault()
                          void commitRename(item)
                        }
                      }}
                      className="h-5 min-w-0 flex-1 rounded bg-background px-1.5 text-xs outline-none ring-1 ring-primary/60"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => openThreadTab(item.name, title, null)}
                      className="min-w-0 flex-1 truncate text-left"
                    >
                      {title}
                    </button>
                  )}

                  {!isRenaming && item.cwd ? (
                    <span className="inline-flex max-w-20 shrink-0 items-center gap-0.5 truncate font-mono text-[10px] text-muted-foreground group-hover:hidden">
                      <Folder aria-hidden="true" className="size-2.5" />
                      {pathBasename(item.cwd)}
                    </span>
                  ) : null}

                  {!isRenaming ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={t("actions")}
                          className="hidden shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground group-hover:inline-flex"
                        >
                          <Ellipsis aria-hidden="true" className="size-3.5" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onSelect={() => {
                            setRenamingName(item.name)
                            setRenameDraft(title)
                          }}
                        >
                          <Pencil className="mr-1.5 size-3.5" />
                          {t("rename")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="text-destructive"
                          onSelect={() => void handleDelete(item)}
                        >
                          <Trash2 className="mr-1.5 size-3.5" />
                          {t("delete")}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    </div>
  )
}

/**
 * 侧栏统一入口（仅 2 个 Tab）：
 * - `[ 专家 ]`（默认）：全局专家列表，无项目强依赖，点击直达该专家最近活跃会话（无则自动新建）。
 * - `[ 群组 ]`：多 Agent 编排，打开项目时兼容既有项目群聊，无项目时支持管理/新建全局群组。
 */
export function GroupMembersPanel({
  folderId,
  active = true,
}: {
  folderId?: number | null
  /** 侧栏打开且停在群组/专家视图。 */
  active?: boolean
}) {
  const t = useTranslations("BerthTasks.threads")
  const [tab, setTab] = useState<SidebarGroupTab>("experts")
  const [threads, setThreads] = useState<GlobalThreadSummary[]>([])

  const loadThreads = useCallback(async () => {
    const response = await listGlobalThreads()
    if (response.ok) {
      setThreads(response.result.threads)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    const timer = window.setTimeout(() => {
      void loadThreads()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [active, loadThreads])

  useDataReload(GLOBAL_THREADS_TOPIC, loadThreads, active)

  return (
    <GroupDeviceContext.Provider value={deviceOf(folderId)}>
      <div className="flex h-full min-h-0 flex-col border-t border-border/60 bg-muted/20">
        <SidebarHeaderTabs<SidebarGroupTab>
          tabs={[
            { id: "experts", label: t("tabExperts") },
            { id: "groups", label: t("tabGroups") },
          ]}
          value={tab}
          onChange={setTab}
        />

        {tab === "experts" ? (
          <GlobalExpertsTab threads={threads} onReloadThreads={loadThreads} />
        ) : folderId != null ? (
          <div className="min-h-0 flex-1 space-y-3 overflow-auto px-2 py-2">
            <RemoteDeviceVersionNotice folderId={folderId} />
            <GroupList key={`groups-${folderId}`} folderId={folderId} />
          </div>
        ) : (
          <GlobalGroupsFallbackList
            threads={threads}
            onReloadThreads={loadThreads}
          />
        )}
      </div>
    </GroupDeviceContext.Provider>
  )
}
