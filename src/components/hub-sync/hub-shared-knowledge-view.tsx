"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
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
import { useOpenLinkOrFile } from "@/components/ai-elements/link-safety"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { Input } from "@/components/ui/input"
import { buildHubNoteTabId } from "@/lib/files/file-workspace-tab"
import { getHubSessionKey } from "@/lib/transport"
import { KNOWLEDGE_FILES_TOPIC, useDataReload } from "@/lib/data-watch"
import {
  findKnowledgeFileUri,
  knowledgeFileProblems,
} from "@/lib/knowledge-files"
import { SyncMark } from "@/components/hub/sync-mark"
import {
  buildKnowledgeFolderTree,
  loadSharedNote,
  useSharedKnowledge,
  type KnowledgeFolderNode,
  type SharedNoteSummary,
} from "@/lib/hub-knowledge"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { cn } from "@/lib/utils"
import { closeAllHubWorkspaceTabs, openHubNoteTab } from "./hub-workspace-tabs"

/** 每层嵌套目录的左缩进增量（px）。 */
const TREE_INDENT_STEP_PX = 12
const TREE_BASE_PADDING_PX = 6

/**
 * Hub 显式共享笔记侧栏视图：
 * - 顶栏与本机知识库统一，经 SidebarHeaderActions 提供搜索、新建、刷新；
 * - 列表按 `folder` 的 `/` 路径组织为默认折叠的多层目录树，单击在主阅读区打开（默认预览态）。
 */
export function HubSharedKnowledgeView() {
  const t = useTranslations("HubSync")
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState("")
  const [expandedFolders, setExpandedFolders] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const { status, canWrite, notes, staleNoteIds, refresh } = useSharedKnowledge(
    query ? { query } : null
  )
  const [fileProblems, setFileProblems] = useState<Record<string, string>>({})
  const loadFileProblems = useCallback(
    () => void knowledgeFileProblems().then(setFileProblems),
    []
  )
  useEffect(loadFileProblems, [loadFileProblems, notes.length])
  useDataReload(KNOWLEDGE_FILES_TOPIC, loadFileProblems)
  const activeFileTabId = useWorkspaceFileStore((s) => s.activeFileTabId)
  const openLinkOrFile = useOpenLinkOrFile()

  // 带原件的来源文章：点开直接打开原件，与点正文里的原件链接同一条路；读不到链接时退回打开文章。
  const openNote = async (note: SharedNoteSummary) => {
    if (note.file) {
      const detail = await loadSharedNote(note.id).catch(() => null)
      const uri = detail ? findKnowledgeFileUri(detail.body.markdown) : null
      if (uri) {
        await openLinkOrFile(uri)
        return
      }
    }
    openHubNoteTab(note.id, note.title)
  }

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

  const { folders, rootNotes } = useMemo(
    () => buildKnowledgeFolderTree(notes),
    [notes]
  )

  const toggleFolder = (folderPath: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderPath)) next.delete(folderPath)
      else next.add(folderPath)
      return next
    })
  }

  const closeSearch = () => {
    setSearching(false)
    setQuery("")
  }

  const renderNoteRow = (note: SharedNoteSummary, depth: number) => {
    const tabId = buildHubNoteTabId(note.id)
    const active = activeFileTabId === tabId
    const stale = staleNoteIds[note.id] !== undefined
    const paddingLeft =
      depth === 0
        ? TREE_BASE_PADDING_PX + 2
        : TREE_BASE_PADDING_PX + depth * TREE_INDENT_STEP_PX + 14
    const row = (
      <button
        key={note.id}
        type="button"
        onClick={() => void openNote(note)}
        style={{ paddingLeft }}
        className={cn(
          "flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-xs transition-colors hover:bg-sidebar-accent/70",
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
        <SyncMark problem={fileProblems[note.id]} />
        {stale ? (
          <span
            title={t("stale")}
            className="size-1.5 shrink-0 rounded-full bg-amber-500"
          />
        ) : null}
      </button>
    )
    if (!note.file) return row
    return (
      <ContextMenu key={note.id}>
        <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => openHubNoteTab(note.id, note.title)}>
            {t("openArticle")}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    )
  }

  const renderFolderNode = (node: KnowledgeFolderNode, depth: number) => {
    const expanded = Boolean(query) || expandedFolders.has(node.path)
    const Chevron = expanded ? ChevronDown : ChevronRight
    const paddingLeft = TREE_BASE_PADDING_PX + depth * TREE_INDENT_STEP_PX
    return (
      <section key={node.path} aria-label={node.path}>
        <button
          type="button"
          onClick={() => toggleFolder(node.path)}
          aria-expanded={expanded}
          style={{ paddingLeft }}
          className="flex h-7 w-full items-center gap-1.5 rounded-md pr-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground"
        >
          <Chevron className="size-3.5 shrink-0" />
          <Folder className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
          <span className="shrink-0 text-[0.6875rem] tabular-nums opacity-70">
            {node.totalNotes}
          </span>
        </button>
        {expanded ? (
          <div className="flex flex-col gap-0.5">
            {node.children.map((child) => renderFolderNode(child, depth + 1))}
            {node.notes.map((note) => renderNoteRow(note, depth + 1))}
          </div>
        ) : null}
      </section>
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
          {folders.map((node) => renderFolderNode(node, 0))}
          {rootNotes.map((note) => renderNoteRow(note, 0))}
        </div>
      </div>
    </div>
  )
}
