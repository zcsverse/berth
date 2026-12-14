"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
} from "@/components/layout/sidebar/sidebar-header"
import { Input } from "@/components/ui/input"
import { buildHubNoteTabId } from "@/lib/files/file-workspace-tab"
import { getHubSessionKey } from "@/lib/transport"
import { useSharedKnowledge, type SharedNoteSummary } from "@/lib/hub-knowledge"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { cn } from "@/lib/utils"
import { closeAllHubWorkspaceTabs, openHubNoteTab } from "./hub-workspace-tabs"

interface NoteFolderGroup {
  folder: string
  notes: SharedNoteSummary[]
}

/**
 * Hub 显式共享笔记侧栏视图：
 * - 顶栏与本机知识库统一，经 SidebarHeaderActions 提供搜索、新建、刷新；
 * - 列表按 folder 组织为可折叠目录树，单击在主阅读区打开（默认预览态）。
 */
export function HubSharedKnowledgeView() {
  const t = useTranslations("HubSync")
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState("")
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const { status, canWrite, notes, staleNoteIds, refresh } = useSharedKnowledge(
    query ? { query } : null
  )
  const activeFileTabId = useWorkspaceFileStore((s) => s.activeFileTabId)

  // R17：切域 / 同地址换凭据 / 退网 / 撤权时立即清理已打开的共享笔记 Tab。
  const sessionKey = status ? getHubSessionKey(status) : null
  const sessionKeyRef = useRef(sessionKey)
  useEffect(() => {
    if (!sessionKey) return
    const previous = sessionKeyRef.current
    sessionKeyRef.current = sessionKey
    if (previous !== null && previous !== sessionKey) {
      closeAllHubWorkspaceTabs()
    }
  }, [sessionKey])

  const { rootNotes, folderGroups } = useMemo(() => {
    const roots: SharedNoteSummary[] = []
    const byFolder = new Map<string, SharedNoteSummary[]>()
    for (const note of notes) {
      const folder = note.folder?.trim()
      if (!folder) {
        roots.push(note)
      } else {
        const list = byFolder.get(folder) ?? []
        list.push(note)
        byFolder.set(folder, list)
      }
    }
    const groups: NoteFolderGroup[] = Array.from(byFolder.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([folder, items]) => ({ folder, notes: items }))
    return { rootNotes: roots, folderGroups: groups }
  }, [notes])

  const toggleFolder = (folder: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folder)) next.delete(folder)
      else next.add(folder)
      return next
    })
  }

  const closeSearch = () => {
    setSearching(false)
    setQuery("")
  }

  const renderNoteRow = (note: SharedNoteSummary, nested: boolean) => {
    const tabId = buildHubNoteTabId(note.id)
    const active = activeFileTabId === tabId
    const stale = staleNoteIds[note.id] !== undefined
    return (
      <button
        key={note.id}
        type="button"
        onClick={() => openHubNoteTab(note.id, note.title)}
        className={cn(
          "flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-xs transition-colors hover:bg-sidebar-accent/70",
          nested ? "pl-6" : "pl-2",
          active &&
            "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
        )}
      >
        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{note.title}</span>
        {note.tags.length > 0 ? (
          <span className="max-w-20 shrink-0 truncate rounded bg-muted px-1 py-0.2 text-[0.625rem] text-muted-foreground">
            {note.tags[0]}
          </span>
        ) : null}
        {stale ? (
          <span
            title={t("stale")}
            className="size-1.5 shrink-0 rounded-full bg-amber-500"
          />
        ) : null}
      </button>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SidebarHeaderActions>
        <SidebarHeaderButton
          icon={searching ? X : Search}
          label={searching ? t("closeSearch") : t("search")}
          onClick={() => (searching ? closeSearch() : setSearching(true))}
        />
        {canWrite ? (
          <SidebarHeaderButton
            icon={Plus}
            label={t("newNote")}
            onClick={() => openHubNoteTab(null, t("newNote"))}
          />
        ) : null}
        <SidebarHeaderButton
          icon={RefreshCw}
          label={t("refresh")}
          onClick={() => void refresh()}
        />
      </SidebarHeaderActions>

      {searching ? (
        <div className="shrink-0 border-b border-border/50 px-2 py-1.5">
          <Input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") closeSearch()
            }}
            placeholder={t("searchPlaceholder")}
            className="h-7 text-xs"
          />
        </div>
      ) : null}

      {status && !canWrite ? (
        <div className="shrink-0 border-b border-border/50 px-2.5 py-1 text-[0.6875rem] text-muted-foreground">
          {status?.online ? t("readonly") : t("offline")}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        <div className="flex flex-col gap-0.5">
          {folderGroups.map((group) => {
            const collapsed = !query && collapsedFolders.has(group.folder)
            const Chevron = collapsed ? ChevronRight : ChevronDown
            return (
              <section key={group.folder} aria-label={group.folder}>
                <button
                  type="button"
                  onClick={() => toggleFolder(group.folder)}
                  aria-expanded={!collapsed}
                  className="flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground"
                >
                  <Chevron className="size-3.5 shrink-0" />
                  <Folder className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">
                    {group.folder}
                  </span>
                  <span className="shrink-0 text-[0.6875rem] tabular-nums opacity-70">
                    {group.notes.length}
                  </span>
                </button>
                {collapsed ? null : (
                  <div className="flex flex-col gap-0.5">
                    {group.notes.map((note) => renderNoteRow(note, true))}
                  </div>
                )}
              </section>
            )
          })}
          {rootNotes.map((note) => renderNoteRow(note, false))}
        </div>
      </div>
    </div>
  )
}
