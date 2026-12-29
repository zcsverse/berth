"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import {
  Bot,
  Ellipsis,
  Pencil,
  Plus,
  Settings,
  Trash2,
  Users,
} from "lucide-react"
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
import {
  createGlobalThread,
  deleteGlobalThread,
  listGlobalThreads,
  renameGlobalThread,
  threadExpertId,
  type GlobalThreadStatus,
  type GlobalThreadSummary,
} from "@/lib/agent/berth-group"
import { GLOBAL_THREADS_TOPIC, useDataReload } from "@/lib/data-watch"
import { buildThreadTabId } from "@/lib/files/file-workspace-tab"
import { toast } from "@/lib/notify"
import { cn, isImeKey } from "@/lib/utils"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useGlobalExpertRuntimes } from "./expert-runtime-store"
import { ExpertDefaultsButton, ExpertNewButton } from "./group-experts"
import type { MemberStatus } from "./group-model"
import { MemberAvatar, MemberDot } from "./member-avatar"
import {
  closeThreadTab,
  openExpertTab,
  openThreadTab,
  startExpertThread,
  updateThreadTabTitle,
} from "./thread-workspace-tabs"

type SidebarGroupTab = "experts" | "groups"

/** 将全局线程状态映射为成员状态点类型。 */
function threadStatusToMemberStatus(
  status: GlobalThreadStatus
): MemberStatus | null {
  if (status === "running") return "working"
  if (status === "permission" || status === "error") return "attention"
  return null
}

const STATUS_RANK: Record<GlobalThreadStatus, number> = {
  permission: 3,
  running: 2,
  error: 1,
  idle: 0,
}

/** 一位专家说过话的对话里最近的一条，以及所有对话中最该让人看到的状态。 */
function expertActivity(
  threads: readonly GlobalThreadSummary[],
  expertId: string
) {
  const mine = threads
    .filter((item) => item.updatedAt && threadExpertId(item) === expertId)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const top = mine.reduce<GlobalThreadSummary | null>(
    (best, item) =>
      !best || STATUS_RANK[item.status] > STATUS_RANK[best.status]
        ? item
        : best,
    null
  )
  return { latest: mine[0] ?? null, top, status: top?.status ?? "idle" }
}

const ROW_BUTTON =
  "rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"

/**
 * 侧栏「专家」：聊过的按最近活跃排在前面，其余只列名字。
 * 点一下在辅助面板接着上次的对话（没有就新开）；等审批的先打开那一条。
 */
function GlobalExpertsTab({
  threads,
  onReloadThreads,
}: {
  threads: readonly GlobalThreadSummary[]
  onReloadThreads: () => Promise<void>
}) {
  const t = useTranslations("BerthTasks.threads")
  const tGroup = useTranslations("BerthTasks.group")
  const formatter = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const { entries } = useGlobalExpertRuntimes()
  const chatting = useWorkspaceFileStore((state) => {
    const tab = state.fileTabs.find((item) => item.kind === "expert-chat")
    return tab?.kind === "expert-chat" ? tab.expertId : null
  })
  const [query, setQuery] = useState("")
  const opening = useRef(false)

  const startNew = async (expertId: string) => {
    if (opening.current) return
    opening.current = true
    try {
      await startExpertThread(expertId)
      await onReloadThreads()
    } finally {
      opening.current = false
    }
  }

  const keyword = query.trim().toLowerCase()
  const rows = entries
    .filter((entry) =>
      `${entry.name} ${entry.id}`.toLowerCase().includes(keyword)
    )
    .map((entry) => ({ entry, ...expertActivity(threads, entry.id) }))
  const recent = rows
    .filter((row) => row.latest)
    .sort((a, b) => (b.latest?.updatedAt ?? 0) - (a.latest?.updatedAt ?? 0))
  const others = rows.filter((row) => !row.latest)

  const renderRow = ({ entry, latest, top, status }: (typeof rows)[number]) => {
    const dot = threadStatusToMemberStatus(status)
    const name = entry.name || entry.id
    const open = status === "permission" ? top : latest
    return (
      <li
        key={entry.id}
        className={cn(
          "group flex items-center gap-2 rounded-md px-2 text-xs transition-colors hover:bg-accent/60",
          chatting === entry.id && "bg-accent text-accent-foreground"
        )}
      >
        <button
          type="button"
          aria-label={name}
          onClick={() =>
            open
              ? openThreadTab(open.name, open.title, entry.id)
              : void startNew(entry.id)
          }
          className="flex min-h-8 min-w-0 flex-1 items-center gap-2.5 py-1 text-left"
        >
          <span className="relative shrink-0 text-muted-foreground">
            <MemberAvatar name={entry.id} />
            {dot ? (
              <MemberDot
                status={dot}
                className="absolute -right-1 -bottom-0.5 size-2 ring-2 ring-background"
              />
            ) : null}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{name}</span>
            {latest ? (
              <span className="block truncate text-[11px] text-muted-foreground">
                {latest.title || latest.lastText}
              </span>
            ) : null}
          </span>
          {latest?.updatedAt ? (
            <span
              className={cn(
                "shrink-0 text-[11px] text-muted-foreground group-focus-within:hidden group-hover:hidden",
                status === "permission" && "text-warning"
              )}
            >
              {status === "idle"
                ? formatter.relativeTime(new Date(latest.updatedAt), now)
                : t(`status.${status}`)}
            </span>
          ) : null}
        </button>
        <span className="hidden shrink-0 items-center group-focus-within:flex group-hover:flex">
          <button
            type="button"
            aria-label={t("newSession")}
            title={t("newSession")}
            onClick={() => void startNew(entry.id)}
            className={ROW_BUTTON}
          >
            <Plus aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={t("configureExpert")}
            title={t("configureExpert")}
            onClick={() => openExpertTab(entry.id, name)}
            className={ROW_BUTTON}
          >
            <Settings aria-hidden="true" className="size-3.5" />
          </button>
        </span>
      </li>
    )
  }

  const section = (label: string, items: typeof rows) =>
    items.length > 0 ? (
      <section className="mb-2">
        <h3 className="px-2 py-1 text-[11px] text-muted-foreground">{label}</h3>
        <ul className="space-y-px">{items.map(renderRow)}</ul>
      </section>
    ) : null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SidebarHeaderActions>
        <ExpertDefaultsButton />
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
        {section(t("recent"), recent)}
        {section(t("otherExperts"), others)}
      </div>
    </div>
  )
}

/** 全局多 Agent 群组列表（不绑死单项目目录，文件列表行样式）。 */
function GlobalGroupsTab({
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

  const { entries } = useGlobalExpertRuntimes()
  const memberNames = (item: GlobalThreadSummary) =>
    item.members
      .map((id) => entries.find((entry) => entry.id === id)?.name || id)
      .join(t("listSeparator"))

  const groups = useMemo(
    () =>
      threads
        .filter((item) => !threadExpertId(item))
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
        response.result.title || t("newGroup")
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
                    "group flex min-h-8 items-center gap-2.5 rounded-md px-2 py-1 text-xs transition-colors hover:bg-accent/60",
                    selected && "bg-accent text-accent-foreground"
                  )}
                >
                  <span className="relative shrink-0 text-muted-foreground">
                    <Users
                      aria-hidden="true"
                      strokeWidth={1.75}
                      className="size-4"
                    />
                    {dotStatus ? (
                      <MemberDot
                        status={dotStatus}
                        className="absolute -right-1 -bottom-0.5 size-2 ring-2 ring-background"
                      />
                    ) : null}
                  </span>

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
                        } else if (event.key === "Enter" && !isImeKey(event)) {
                          event.preventDefault()
                          void commitRename(item)
                        }
                      }}
                      className="h-5 min-w-0 flex-1 rounded bg-background px-1.5 text-xs outline-none ring-1 ring-primary/60"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => openThreadTab(item.name, title)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <span className="block truncate font-medium">
                        {title}
                      </span>
                      {item.members.length > 0 ? (
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {memberNames(item)}
                        </span>
                      ) : null}
                    </button>
                  )}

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
 * - `[ 专家 ]`（默认）：专家列表，点击在辅助面板打开最近的对话（没有就新开）。
 * - `[ 群组 ]`：全局多 Agent 群组，新建、改名、删除都在这里。
 */
export function GroupMembersPanel({
  active = true,
}: {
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
    <div className="flex h-full min-h-0 flex-col">
      <SidebarHeaderTabs<SidebarGroupTab>
        tabs={[
          { id: "experts", label: t("tabExperts"), icon: Bot },
          { id: "groups", label: t("tabGroups"), icon: Users },
        ]}
        value={tab}
        onChange={setTab}
      />

      {tab === "experts" ? (
        <GlobalExpertsTab threads={threads} onReloadThreads={loadThreads} />
      ) : (
        <GlobalGroupsTab threads={threads} onReloadThreads={loadThreads} />
      )}
    </div>
  )
}
