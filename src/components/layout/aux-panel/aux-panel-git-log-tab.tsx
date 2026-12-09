"use client"

import {
  Fragment,
  type ReactElement,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { Virtualizer, type VirtualizerHandle } from "virtua"
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  CloudCheck,
  CloudOff,
  GitBranch,
  GitBranchPlus,
  Hash,
  RefreshCw,
  RotateCcw,
  User,
  X,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { LineCounts } from "@/components/layout/git/line-counts"
import { parseDate } from "@/components/layout/git/git-log-timeline"
import { Button } from "@/components/ui/button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Skeleton } from "@/components/ui/skeleton"
import { AuxPanelNoFolderEmpty } from "@/components/layout/aux-panel/aux-panel-no-folder-empty"
import { subscribe } from "@/lib/platform"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useWorkspaceStateStore } from "@/hooks/workspace/use-workspace-state-store"
import { useIsMobile } from "@/hooks/use-mobile"
import {
  invalidateGitFolderCache,
  loadCachedGitLog,
  peekCachedGitLog,
} from "@/lib/git/git-folder-cache"
import {
  getGitBranch,
  gitCurrentUser,
  gitListAllBranches,
  gitNewBranch,
  gitReset,
  gitSearchAuthors,
} from "@/lib/api"
import type { GitBranchList, GitLogEntry, GitResetMode } from "@/lib/types"
import { toast } from "@/lib/notify"
import { isNotAGitRepoError, toErrorMessage } from "@/lib/app-error"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  buildBranchTree,
  buildRemoteBranchSections,
  containsBranch,
  expandedKeysForBranch,
  localBranchItems,
  type BranchTreeNode,
} from "@/lib/git/branch-tree"
import { useBranchTreeExpansion } from "@/hooks/workspace/use-branch-tree-expansion"

// Commits load in pages of PAGE_SIZE via the backend `skip` offset; the next
// page is fetched once the scroll comes within LOAD_MORE_PX of the estimated
// end (VSCode/IDEA-style incremental history loading).
const PAGE_SIZE = 100
const LOAD_MORE_PX = 800

// Recently-filtered authors, persisted per folder (IDEA-style "recent users").
// We deliberately do NOT scan the whole repo for authors (slow); the dropdown is
// seeded from this local history plus the current user, with free-text search.
const RECENT_AUTHORS_KEY_PREFIX = "berth:gitlog:recent-authors:"
const RECENT_AUTHORS_MAX = 8

function loadRecentAuthors(folderPath: string): string[] {
  if (typeof window === "undefined") return []
  try {
    const raw = localStorage.getItem(RECENT_AUTHORS_KEY_PREFIX + folderPath)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((x): x is string => typeof x === "string")
      .slice(0, RECENT_AUTHORS_MAX)
  } catch {
    return []
  }
}

function saveRecentAuthors(folderPath: string, authors: string[]): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(
      RECENT_AUTHORS_KEY_PREFIX + folderPath,
      JSON.stringify(authors)
    )
  } catch {
    // Ignore quota / serialization errors — recent authors are best-effort.
  }
}

// Prepend `author` to the recent list, dedupe (exact match), cap length. Pure.
export function addRecentAuthor(recent: string[], author: string): string[] {
  return [author, ...recent.filter((a) => a !== author)].slice(
    0,
    RECENT_AUTHORS_MAX
  )
}

// Drop `author` from the recent list (exact match). Pure.
export function removeRecentAuthor(recent: string[], author: string): string[] {
  return recent.filter((a) => a !== author)
}

// The last branch/author filter, persisted per folder path so the tab reopens on
// the same view. `null` for either means the default (all branches / all
// authors); when both are null the entry is dropped to keep storage tidy.
const SELECTION_KEY_PREFIX = "berth:gitlog:selection:"

type GitLogSelection = { branch: string | null; author: string | null }

function loadSelection(folderPath: string): GitLogSelection {
  if (typeof window === "undefined") return { branch: null, author: null }
  try {
    const raw = localStorage.getItem(SELECTION_KEY_PREFIX + folderPath)
    if (!raw) return { branch: null, author: null }
    const parsed = JSON.parse(raw)
    return {
      branch: typeof parsed?.branch === "string" ? parsed.branch : null,
      author: typeof parsed?.author === "string" ? parsed.author : null,
    }
  } catch {
    return { branch: null, author: null }
  }
}

function saveSelection(folderPath: string, selection: GitLogSelection): void {
  if (typeof window === "undefined") return
  try {
    if (selection.branch == null && selection.author == null) {
      window.localStorage.removeItem(SELECTION_KEY_PREFIX + folderPath)
      return
    }
    window.localStorage.setItem(
      SELECTION_KEY_PREFIX + folderPath,
      JSON.stringify(selection)
    )
  } catch {
    // Best-effort — a failed persist just means the view won't be restored.
  }
}

const emitEvent = async (event: string, payload?: unknown) => {
  try {
    const { emit } = await import("@tauri-apps/api/event")
    await emit(event, payload)
  } catch {
    // not in Tauri
  }
}

function formatRelativeTime(
  dateStr: string,
  t: (
    key:
      | "time.monthsAgo"
      | "time.daysAgo"
      | "time.hoursAgo"
      | "time.minsAgo"
      | "time.justNow",
    values?: { count: number }
  ) => string
): string {
  const date = new Date(dateStr)
  if (Number.isNaN(date.getTime())) return dateStr

  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffMin = Math.floor(diffMs / 60_000)
  const diffHour = Math.floor(diffMin / 60)
  const diffDay = Math.floor(diffHour / 24)

  if (diffDay > 30) {
    const diffMonth = Math.floor(diffDay / 30)
    return t("time.monthsAgo", { count: diffMonth })
  }
  if (diffDay > 0) return t("time.daysAgo", { count: diffDay })
  if (diffHour > 0) return t("time.hoursAgo", { count: diffHour })
  if (diffMin > 0) return t("time.minsAgo", { count: diffMin })
  return t("time.justNow", { count: 0 })
}

function getPushStatusMeta(
  pushed: boolean | null,
  labels: {
    pushed: string
    notPushed: string
    unknown: string
  }
): {
  label: string
  icon: typeof CloudCheck
  className: string
} {
  if (pushed === true) {
    return {
      label: labels.pushed,
      icon: CloudCheck,
      className: "text-emerald-500",
    }
  }

  if (pushed === false) {
    return {
      label: labels.notPushed,
      icon: CloudOff,
      className: "text-amber-500",
    }
  }

  return {
    label: labels.unknown,
    icon: CircleHelp,
    className: "text-muted-foreground",
  }
}

interface CommitBranchTarget {
  fullHash: string
  shortHash: string
}

interface CommitResetTarget {
  fullHash: string
  shortHash: string
  message: string
}

function BranchSelector({
  branchList,
  currentBranch,
  selectedBranch,
  onBranchChange,
}: {
  branchList: GitBranchList
  currentBranch: string | null
  // null = the default "all branches" view (git log --all).
  selectedBranch: string | null
  onBranchChange: (branch: string | null) => void
}) {
  const t = useTranslations("Folder.gitLogTab.branchSelector")
  const [popoverOpen, setPopoverOpen] = useState(false)

  // Tree mode (browse) when the search box is empty; flat list (cmdk filters)
  // when the user types — cmdk unmounts filtered items, so collapsed branches
  // would otherwise be unsearchable. Controlled query, cleared on every close.
  const [query, setQuery] = useState("")
  const [prevOpen, setPrevOpen] = useState(popoverOpen)
  if (popoverOpen !== prevOpen) {
    setPrevOpen(popoverOpen)
    if (!popoverOpen) setQuery("")
  }
  const isSearching = query.trim().length > 0

  const localNodes = useMemo(
    () => buildBranchTree(localBranchItems(branchList.local), "local"),
    [branchList.local]
  )
  const remoteSections = useMemo(
    () => buildRemoteBranchSections(branchList.remote),
    [branchList.remote]
  )

  // Auto-expand the prefix groups leading to the selected (or current) branch
  // when the popover opens.
  const seedKeys = useMemo(() => {
    const target = selectedBranch ?? currentBranch
    if (!target) return []
    if (containsBranch(localNodes, target)) {
      return expandedKeysForBranch(localNodes, target)
    }
    for (const section of remoteSections) {
      if (containsBranch(section.nodes, target)) {
        const keys = expandedKeysForBranch(section.nodes, target)
        if (section.key) keys.push(section.key)
        return keys
      }
    }
    return []
  }, [selectedBranch, currentBranch, localNodes, remoteSections])

  const { isExpanded, toggle } = useBranchTreeExpansion(popoverOpen, seedKeys)

  const handleSelect = (branch: string | null) => {
    setPopoverOpen(false)
    if (branch !== selectedBranch) onBranchChange(branch)
  }

  const indentStyle = (depth: number) => ({
    paddingLeft: `${0.5 + depth * 0.75}rem`,
  })

  // Recursively render the prefix tree as cmdk items. Group headers toggle
  // expansion (and never close the popover); leaves pick the branch to filter by
  // (its full ref, so a remote like `origin/main` filters that remote).
  const renderTreeItems = (
    nodes: BranchTreeNode[],
    depth: number
  ): ReactElement[] =>
    nodes.flatMap((node) => {
      if (node.type === "group") {
        const groupOpen = isExpanded(node.key)
        const header = (
          <CommandItem
            key={node.key}
            value={node.key}
            aria-expanded={groupOpen}
            onSelect={() => toggle(node.key)}
            style={indentStyle(depth)}
          >
            <ChevronRight
              className={cn(
                "size-3 shrink-0 text-muted-foreground/70 transition-transform",
                groupOpen && "rotate-90"
              )}
            />
            <span className="min-w-0 flex-1 truncate">{node.label}</span>
            <span className="shrink-0 text-xs text-muted-foreground/60">
              {node.count}
            </span>
          </CommandItem>
        )
        return groupOpen
          ? [header, ...renderTreeItems(node.children, depth + 1)]
          : [header]
      }
      const isSelected = node.fullName === selectedBranch
      return [
        <CommandItem
          key={node.key}
          value={node.key}
          title={node.fullName}
          onSelect={() => handleSelect(node.fullName)}
          style={indentStyle(depth)}
        >
          <GitBranch className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{node.label}</span>
          {node.fullName === currentBranch && (
            <span className="shrink-0 text-[10px] text-muted-foreground">
              {t("current")}
            </span>
          )}
          {isSelected && <Check className="size-3.5 shrink-0" />}
        </CommandItem>,
      ]
    })

  const renderFlatItem = (fullName: string, scope: "local" | "remote") => {
    const isSelected = fullName === selectedBranch
    return (
      // Prefix the cmdk value with the scope so an identically named local and
      // remote ref (e.g. a local branch literally called `origin/x`) stay
      // distinct rows; onSelect still filters by the raw ref.
      <CommandItem
        key={`${scope}-${fullName}`}
        value={`${scope} ${fullName}`}
        title={fullName}
        onSelect={() => handleSelect(fullName)}
      >
        <GitBranch className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{fullName}</span>
        {fullName === currentBranch && (
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {t("current")}
          </span>
        )}
        {isSelected && <Check className="size-3.5 shrink-0" />}
      </CommandItem>
    )
  }

  return (
    // The popover trigger and the clear (✕) button are siblings — never nested
    // — mirroring AuthorFilter. The rounded hover/open background lives on THIS
    // wrapper (not the trigger) so hovering either the trigger or the ✕ lights
    // the whole control as one pill (mirrors the bottom status-bar branch
    // selector). -ml-1 pulls the wrapper's left rim out to the 8px guide so the
    // pill lines up with the expanded commit card's border (8px row inset); the
    // trigger's pl-1 then drops the branch glyph onto the 13px guide (8px + 1px
    // card border + 4px), flush with each commit's leading push glyph. Default
    // (no selection) shows just the "Branch" label; a ✕ appears once a branch is
    // picked to clear back to the all-branches view.
    <div className="-ml-1 flex min-w-0 shrink items-center rounded-full transition-colors hover:bg-foreground/10 has-data-[state=open]:bg-foreground/10">
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className={cn(
              "h-8 max-w-[12rem] min-w-0 shrink justify-start gap-1.5 rounded-full pl-1 text-sm font-normal hover:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent",
              // Selected: the trailing chevron is gone (replaced by the sibling
              // ✕ button), so drop the trailing padding to pr-0.5. The ✕ button's
              // own ~5px of internal padding then leaves a tight ~7px gap from the
              // branch name instead of the old 13px chasm. Unselected keeps pr-2
              // so the chevron has breathing room.
              selectedBranch
                ? "pr-0.5 text-foreground/80 hover:text-foreground"
                : "pr-2 text-muted-foreground hover:text-foreground/80"
            )}
            title={selectedBranch ?? t("label")}
          >
            <GitBranch className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate text-left">
              {selectedBranch ?? t("label")}
            </span>
            {!selectedBranch && (
              <ChevronDown className="size-3 shrink-0 opacity-50" />
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={6}
          className="w-72 overflow-hidden p-0"
        >
          <Command className="rounded-2xl" shouldFilter={isSearching}>
            <CommandInput
              placeholder={t("searchBranch")}
              aria-label={t("searchBranch")}
              value={query}
              onValueChange={setQuery}
            />
            <CommandList>
              <CommandEmpty>{t("noBranches")}</CommandEmpty>
              {branchList.local.length > 0 && (
                <CommandGroup heading={t("localBranches")}>
                  {isSearching
                    ? branchList.local.map((b) => renderFlatItem(b, "local"))
                    : renderTreeItems(localNodes, 0)}
                </CommandGroup>
              )}
              {branchList.remote.length > 0 && (
                <CommandGroup heading={t("remoteBranches")}>
                  {isSearching
                    ? branchList.remote.map((b) => renderFlatItem(b, "remote"))
                    : remoteSections.map((section) =>
                        section.remoteName == null ? (
                          <Fragment key="remote-single">
                            {renderTreeItems(section.nodes, 0)}
                          </Fragment>
                        ) : (
                          <Fragment key={section.key}>
                            <CommandItem
                              value={section.key}
                              aria-expanded={isExpanded(section.key)}
                              onSelect={() => toggle(section.key)}
                              style={indentStyle(0)}
                            >
                              <ChevronRight
                                className={cn(
                                  "size-3 shrink-0 text-muted-foreground/70 transition-transform",
                                  isExpanded(section.key) && "rotate-90"
                                )}
                              />
                              <span className="min-w-0 flex-1 truncate">
                                {section.remoteName}
                              </span>
                              <span className="shrink-0 text-xs text-muted-foreground/60">
                                {section.count}
                              </span>
                            </CommandItem>
                            {isExpanded(section.key) &&
                              renderTreeItems(section.nodes, 1)}
                          </Fragment>
                        )
                      )}
                </CommandGroup>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {selectedBranch && (
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 text-muted-foreground hover:bg-transparent hover:text-foreground dark:hover:bg-transparent"
          onClick={() => handleSelect(null)}
          title={t("clearBranchFilterAria")}
          aria-label={t("clearBranchFilterAria")}
        >
          <X className="size-3.5" />
        </Button>
      )}
    </div>
  )
}

function RefreshButton({
  onRefresh,
  refreshing,
  className,
}: {
  onRefresh: () => void
  refreshing: boolean
  className?: string
}) {
  const t = useTranslations("Folder.gitLogTab.branchSelector")
  return (
    // Round hover circle, part of the header's one control system: same h-8
    // height + rounded-full + foreground/10 hover as the branch/author pills
    // (foreground/10 in both themes, overriding the ghost variant's muted
    // default). -mr-1 pushes the circle's right rim out to the 8px guide so it
    // lines up with the expanded commit card's border and mirrors the branch
    // pill's left rim; size-8 (not a narrow w-6) keeps it a clean circle with the
    // glyph centered.
    <Button
      variant="ghost"
      size="icon"
      className={cn(
        "-mr-1 size-8 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground dark:hover:bg-foreground/10",
        className
      )}
      onClick={onRefresh}
      disabled={refreshing}
      title={t("refreshCommitHistory")}
      aria-label={t("refreshCommitHistory")}
    >
      <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
    </Button>
  )
}

function AuthorFilter({
  meName,
  recentAuthors,
  selectedAuthor,
  folderPath,
  onAuthorChange,
  onRemoveRecent,
}: {
  meName: string | null
  recentAuthors: string[]
  selectedAuthor: string | null
  folderPath: string | null
  onAuthorChange: (author: string | null) => void
  onRemoveRecent: (name: string) => void
}) {
  const t = useTranslations("Folder.gitLogTab.authorFilter")
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  // Clear the search each time the popover closes.
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (!open) setQuery("")
  }

  // Backend author search: real repo authors matching the query, most-active
  // first (git shortlog). Runs only while typing — debounced — so there is no
  // upfront full-repo scan. Empty query falls back to the local quick-picks
  // (me + recents). Results are tagged with the query they belong to so the
  // render can tell "still searching" from "searched, no hits" without a separate
  // loading flag — and so the effect never calls setState synchronously.
  const [results, setResults] = useState<{
    folder: string | null
    query: string
    names: string[]
  }>({ folder: null, query: "", names: [] })
  const trimmed = query.trim()
  const isSearching = trimmed.length > 0

  useEffect(() => {
    if (!trimmed || !folderPath) return
    let cancelled = false
    const handle = setTimeout(() => {
      gitSearchAuthors(folderPath, trimmed, 20)
        .then((names) => {
          if (!cancelled)
            setResults({ folder: folderPath, query: trimmed, names })
        })
        .catch(() => {
          if (!cancelled)
            setResults({ folder: folderPath, query: trimmed, names: [] })
        })
    }, 200)
    return () => {
      cancelled = true
      clearTimeout(handle)
    }
  }, [folderPath, trimmed])

  // Results apply to the current query only once their tag matches BOTH the query
  // and the folder (so a popover surviving a repo switch never shows the previous
  // repo's same-query results); until then we're still searching (keeping the
  // "no matches" empty state hidden).
  const resultsReady =
    results.query === trimmed && results.folder === folderPath
  const searchResults = resultsReady ? results.names : []
  const searchPending = isSearching && !resultsReady

  // Recent authors minus "me" (me is pinned separately above them).
  const recentWithoutMe = useMemo(
    () => recentAuthors.filter((name) => name !== meName),
    [recentAuthors, meName]
  )

  // Fallback "Filter by "<query>"" item so an author can always be filtered by
  // the literal typed name even if the backend surfaced nothing (or is
  // unavailable). Hidden when the query already matches a surfaced candidate.
  const showCreate =
    isSearching &&
    trimmed !== meName &&
    !recentAuthors.includes(trimmed) &&
    !searchResults.includes(trimmed)

  const handleSelect = (author: string | null) => {
    setOpen(false)
    if (author !== selectedAuthor) onAuthorChange(author)
  }

  return (
    // The trigger and the clear (✕) button are siblings — never nested (no
    // button-in-button). The rounded hover/open background lives on THIS wrapper
    // (not the trigger) so hovering either the trigger or the ✕ lights the whole
    // control as one pill, mirroring the bottom status-bar branch selector.
    // pl-1 pr-2 matches the branch trigger so the user glyph sits the same 5px
    // inside its pill (13px guide), keeping both selectors' glyphs on one column.
    <div className="flex min-w-0 shrink items-center rounded-full transition-colors hover:bg-foreground/10 has-data-[state=open]:bg-foreground/10">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className={cn(
              "h-8 max-w-[9rem] min-w-0 shrink justify-start gap-1.5 rounded-full pl-1 text-sm font-normal hover:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent",
              // Selected: chevron gone (replaced by the sibling ✕), so drop the
              // trailing padding to pr-0.5 — matches the branch trigger so the ✕
              // sits the same tight ~7px gap from the author name.
              selectedAuthor
                ? "pr-0.5 text-foreground/80 hover:text-foreground"
                : "pr-2 text-muted-foreground hover:text-foreground/80"
            )}
            title={selectedAuthor ?? t("filterByAuthorAria")}
            aria-label={t("filterByAuthorAria")}
          >
            <User className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate text-left">
              {selectedAuthor ?? t("label")}
            </span>
            {!selectedAuthor && (
              <ChevronDown className="size-3 shrink-0 opacity-50" />
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={6}
          className="w-64 overflow-hidden p-0"
        >
          {/* shouldFilter=false: the quick-picks (me + recents) and the backend
              search results are both curated here; cmdk must not re-fuzzy-filter
              the already server-filtered results. */}
          <Command className="rounded-2xl" shouldFilter={false}>
            <CommandInput
              placeholder={t("searchPlaceholder")}
              aria-label={t("searchPlaceholder")}
              value={query}
              onValueChange={setQuery}
            />
            <CommandList>
              {isSearching ? (
                <>
                  {searchResults.length > 0 && (
                    <CommandGroup heading={t("matchingAuthors")}>
                      {searchResults.map((name) => (
                        <CommandItem
                          key={name}
                          value={`result:${name}`}
                          title={name}
                          onSelect={() => handleSelect(name)}
                        >
                          <User className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1 truncate">
                            {name}
                          </span>
                          {selectedAuthor === name && (
                            <Check className="size-3.5 shrink-0" />
                          )}
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  )}
                  {showCreate && (
                    <CommandGroup>
                      <CommandItem
                        value={`literal:${trimmed}`}
                        onSelect={() => handleSelect(trimmed)}
                      >
                        <User className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">
                          {t("filterByQuery", { query: trimmed })}
                        </span>
                      </CommandItem>
                    </CommandGroup>
                  )}
                  {!searchPending &&
                    searchResults.length === 0 &&
                    !showCreate && (
                      <div className="py-6 text-center text-sm text-muted-foreground">
                        {t("noAuthors")}
                      </div>
                    )}
                </>
              ) : (
                <>
                  {meName && (
                    <CommandGroup>
                      <CommandItem
                        value={`me:${meName}`}
                        title={meName}
                        onSelect={() => handleSelect(meName)}
                      >
                        <User className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">
                          {meName}
                        </span>
                        <span className="shrink-0 rounded-sm bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                          {t("you")}
                        </span>
                        {selectedAuthor === meName && (
                          <Check className="size-3.5 shrink-0" />
                        )}
                      </CommandItem>
                    </CommandGroup>
                  )}
                  {recentWithoutMe.length > 0 && (
                    <CommandGroup heading={t("recent")}>
                      {recentWithoutMe.map((name) => (
                        <CommandItem
                          key={name}
                          value={`recent:${name}`}
                          title={name}
                          onSelect={() => handleSelect(name)}
                          className="group/recent"
                        >
                          <User className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1 truncate">
                            {name}
                          </span>
                          {selectedAuthor === name && (
                            <Check className="size-3.5 shrink-0" />
                          )}
                          {/* Remove this author from the recent history. Stops the
                              row's onSelect (cmdk selects on pointer-down/click) so
                              the click only deletes. Revealed on row hover/active. */}
                          <button
                            type="button"
                            title={t("removeFromRecent", { name })}
                            aria-label={t("removeFromRecent", { name })}
                            className="-mr-1 ml-0.5 grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground/60 opacity-0 [@media(hover:none)]:opacity-100 transition hover:bg-foreground/10 hover:text-foreground group-hover/recent:opacity-100 group-data-[selected=true]/recent:opacity-100"
                            onPointerDown={(e) => {
                              e.preventDefault()
                              e.stopPropagation()
                            }}
                            onClick={(e) => {
                              e.preventDefault()
                              e.stopPropagation()
                              onRemoveRecent(name)
                            }}
                          >
                            <X className="size-3" />
                          </button>
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  )}
                  {!meName && recentWithoutMe.length === 0 && (
                    <div className="py-6 text-center text-sm text-muted-foreground">
                      {t("noAuthors")}
                    </div>
                  )}
                </>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {selectedAuthor && (
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 text-muted-foreground hover:bg-transparent hover:text-foreground dark:hover:bg-transparent"
          onClick={() => handleSelect(null)}
          title={t("clearAuthorFilterAria")}
          aria-label={t("clearAuthorFilterAria")}
        >
          <X className="size-3.5" />
        </Button>
      )}
    </div>
  )
}

function LogHeader({
  branchList,
  currentBranch,
  selectedBranch,
  onBranchChange,
  onRefresh,
  refreshing,
  meName,
  recentAuthors,
  selectedAuthor,
  folderPath,
  onAuthorChange,
  onRemoveRecent,
  isMobile,
}: {
  branchList: GitBranchList
  currentBranch: string | null
  selectedBranch: string | null
  onBranchChange: (branch: string | null) => void
  onRefresh: () => void
  refreshing: boolean
  meName: string | null
  recentAuthors: string[]
  selectedAuthor: string | null
  folderPath: string | null
  onAuthorChange: (author: string | null) => void
  onRemoveRecent: (name: string) => void
  isMobile: boolean
}) {
  const hasBranches =
    branchList.local.length > 0 || branchList.remote.length > 0
  if (!hasBranches) return null

  return (
    <div
      className={cn(
        "flex shrink-0 items-center gap-1 border-b px-3",
        // Match the session-details / conversation / file detail headers:
        // desktop h-10 + lightened border; mobile keeps its own sizing.
        isMobile ? "border-border py-2" : "h-10 border-border/50"
      )}
    >
      {/* Branch selector + author filter sit together at the leading edge; the
          refresh button is pushed to the trailing edge with ml-auto. */}
      <BranchSelector
        branchList={branchList}
        currentBranch={currentBranch}
        selectedBranch={selectedBranch}
        onBranchChange={onBranchChange}
      />
      <AuthorFilter
        meName={meName}
        recentAuthors={recentAuthors}
        selectedAuthor={selectedAuthor}
        folderPath={folderPath}
        onAuthorChange={onAuthorChange}
        onRemoveRecent={onRemoveRecent}
      />
      <RefreshButton
        onRefresh={onRefresh}
        refreshing={refreshing}
        className="ml-auto"
      />
    </div>
  )
}

export function GitLogTab({ visible = true }: { visible?: boolean } = {}) {
  const t = useTranslations("Folder.gitLogTab")
  const tCommon = useTranslations("Folder.common")
  const isMobile = useIsMobile()
  // Defer the folder so a cross-folder conversation-tab switch commits first and
  // this tab's git-log refetch + commit-row render runs in a non-blocking
  // transition a frame later instead of janking the switch (see the file-tree /
  // changes tabs). Path-keyed effects ride the deferred folder.
  const { activeFolder } = useActiveFolder()
  const folder = useDeferredValue(activeFolder)
  // True while the deferred render lags a cross-folder switch. During that gap we
  // render the loading skeleton (below) instead of the PREVIOUS folder's commit
  // rows: besides keeping the heavy rebuild off the switch commit, unmounting
  // those rows closes any open row ContextMenu (which portals outside this
  // subtree) so a click can't route a commit diff / file opener to the NEW active
  // folder (openers default to it when folderId is omitted — see
  // resolveTargetFolder). Clears the instant the deferred render catches up.
  const folderStale = activeFolder?.id !== folder?.id
  const { openCommitDiff } = useWorkspaceRuntimeActions()
  const workspaceState = useWorkspaceStateStore(folder?.path ?? null)
  const isGitRepo = workspaceState.isGitRepo
  const [entries, setEntries] = useState<GitLogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notAGitRepo, setNotAGitRepo] = useState(false)
  // Branch filter state
  const [branchList, setBranchList] = useState<GitBranchList>({
    local: [],
    remote: [],
    worktree_branches: [],
  })
  const [currentBranch, setCurrentBranch] = useState<string | null>(null)
  // null = the default "all branches" view (git log --all); a name narrows to
  // that branch.
  const [selectedBranch, setSelectedBranch] = useState<string | null>(null)

  // Author filter state (IDEA-style "User" filter). The dropdown is seeded from
  // the current user (`meName`) plus a locally-persisted `recentAuthors` list —
  // no full-repo author scan. `selectedAuthor` (null = all authors) is threaded
  // into every gitLog call so the whole history filters server-side.
  const [meName, setMeName] = useState<string | null>(null)
  const [recentAuthors, setRecentAuthors] = useState<string[]>([])
  const [selectedAuthor, setSelectedAuthor] = useState<string | null>(null)

  // The folder path whose persisted selection is currently applied. When the
  // (deferred) folder changes we restore that folder's saved branch/author
  // filter *synchronously during render* — before the first log fetch — so the
  // reopened view lands on the same filter in a single fetch, with no
  // all-branches flash. This is React's "adjust state during render" pattern
  // (https://react.dev/reference/react/useState#storing-information-from-previous-renders);
  // it re-renders in place, so fetchLog below is computed with the restored
  // values. Reading localStorage here is a pure, idempotent read.
  const [selectionFolder, setSelectionFolder] = useState<string | null>(null)
  const currentSelectionPath = folder?.path ?? null
  if (currentSelectionPath !== selectionFolder) {
    setSelectionFolder(currentSelectionPath)
    const restored = currentSelectionPath
      ? loadSelection(currentSelectionPath)
      : { branch: null, author: null }
    setSelectedBranch(restored.branch)
    setSelectedAuthor(restored.author)
  }
  // Mirror the live selection into refs so refreshBranches (keyed only on the
  // folder path) can validate/persist against the latest values without being
  // recreated — and re-running its effect — on every filter change.
  const selectedBranchRef = useRef(selectedBranch)
  selectedBranchRef.current = selectedBranch
  const selectedAuthorRef = useRef(selectedAuthor)
  selectedAuthorRef.current = selectedAuthor

  const [newBranchTarget, setNewBranchTarget] =
    useState<CommitBranchTarget | null>(null)
  const [newBranchName, setNewBranchName] = useState("")
  const [creatingBranch, setCreatingBranch] = useState(false)
  const [resetTarget, setResetTarget] = useState<CommitResetTarget | null>(null)
  const [resetMode, setResetMode] = useState<GitResetMode>("mixed")
  const [resetting, setResetting] = useState(false)

  // ── Pagination (infinite scroll) ──────────────────────────────────────────
  // The log loads in PAGE_SIZE pages via the backend `skip` offset and appends
  // older commits as the scroll nears the end (see loadMore / handleVirtuaScroll).
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  // virtua binds to the real OverlayScrollbars viewport (surfaced via the
  // ScrollArea onViewportRef bridge once OS initializes): a ref for the
  // Virtualizer scrollRef + a state flag so it only mounts once the viewport
  // exists (mirrors the sidebar conversation list).
  const viewportRef = useRef<HTMLElement | null>(null)
  const [viewportEl, setViewportEl] = useState<HTMLElement | null>(null)
  const handleViewportRef = useCallback((element: HTMLElement | null) => {
    viewportRef.current = element
    setViewportEl(element)
  }, [])
  const virtualizerRef = useRef<VirtualizerHandle>(null)
  // Generation guard: bumped on every page-0 (re)load so an in-flight loadMore
  // can't append stale commits after a refresh / branch switch. Live snapshots
  // (entries length, hasMore, in-flight) are mirrored to refs so the scroll
  // callback stays referentially stable and never acts on stale state.
  const logGenRef = useRef(0)
  const loadingMoreRef = useRef(false)
  // True while a page-0 (re)load is in flight: appends must not start (their
  // captured length would be reset by the load, punching an offset gap) until it
  // settles.
  const fetchingRef = useRef(false)
  // Kept in sync with state every render AND eagerly on each mutation below, so
  // the scroll callback / loadMore read the just-committed length within the same
  // tick (before React re-renders) and request the correct next offset.
  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const hasMoreRef = useRef(hasMore)
  hasMoreRef.current = hasMore
  // Always the latest folder path, so an in-flight gitCurrentUser() from a
  // previous folder can be discarded if it resolves after a switch (see
  // refreshCurrentUser).
  const folderPathRef = useRef(folder?.path ?? null)
  folderPathRef.current = folder?.path ?? null

  // Close the create-branch / reset dialogs the instant the ACTIVE folder
  // changes (keyed on the live id, not the deferred `folder`) so a dialog opened
  // under the previous folder can't create-branch / reset against the new one
  // after the deferred render settles. The branch/author selection is NOT reset
  // here — it's restored per folder during render (see the selectionFolder
  // adjustment above), which lands each folder's saved filter before its first
  // fetch, so the previous folder's filter never leaks into the new query.
  useEffect(() => {
    setNewBranchTarget(null)
    setResetTarget(null)
  }, [activeFolder?.id])

  const pushStatusLabels = useMemo(
    () => ({
      pushed: t("pushStatus.pushed"),
      notPushed: t("pushStatus.notPushed"),
      unknown: t("pushStatus.unknown"),
    }),
    [t]
  )
  const handleBranchChange = useCallback(
    (branch: string | null) => {
      setSelectedBranch(branch)
      // Persist the pick (paired with the current author) so the tab restores it
      // the next time this folder is opened.
      if (folder?.path) {
        saveSelection(folder.path, { branch, author: selectedAuthor })
      }
    },
    [folder?.path, selectedAuthor]
  )

  const handleAuthorChange = useCallback(
    (author: string | null) => {
      setSelectedAuthor(author)
      if (folder?.path) {
        // Persist the pick (paired with the current branch) so it restores the
        // next time this folder is opened.
        saveSelection(folder.path, { branch: selectedBranch, author })
        // Remember the chosen author so it surfaces in the dropdown next time.
        if (author) {
          const path = folder.path
          setRecentAuthors((prev) => {
            const next = addRecentAuthor(prev, author)
            saveRecentAuthors(path, next)
            return next
          })
        }
      }
    },
    [folder?.path, selectedBranch]
  )

  const handleRemoveRecent = useCallback(
    (name: string) => {
      if (!folder?.path) return
      const path = folder.path
      setRecentAuthors((prev) => {
        const next = removeRecentAuthor(prev, name)
        saveRecentAuthors(path, next)
        return next
      })
    },
    [folder?.path]
  )

  // Current user (`git config user.name`) for the "me" quick-pick. Cheap — no
  // history walk. Guards on the live folder path so a slow response from a
  // previous folder can't overwrite the current folder's value after a switch.
  const refreshCurrentUser = useCallback(async () => {
    const path = folder?.path
    if (!path) return
    try {
      const me = await gitCurrentUser(path)
      if (folderPathRef.current !== path) return
      setMeName(me)
    } catch {
      if (folderPathRef.current !== path) return
      setMeName(null)
    }
  }, [folder?.path])

  const refreshBranches = useCallback(async () => {
    const path = folder?.path
    if (!path) return
    try {
      // `git_list_all_branches` 已在单次 git 调用中顺带返回 current_branch，
      // 仅对不带该字段的旧宿主回退 `getGitBranch`，砍掉一次远程往返。
      const allBranches = await gitListAllBranches(path)
      const current =
        allBranches.current_branch !== undefined
          ? allBranches.current_branch
          : await getGitBranch(path)
      // Ignore a response that resolved after a folder switch.
      if (folderPathRef.current !== path) return
      setBranchList(allBranches)
      setCurrentBranch(current)
      // A restored/selected branch may no longer exist (deleted since it was
      // last used). Once we have this repo's authoritative branch list, drop it
      // back to the all-branches view and forget it so we don't keep restoring a
      // dead branch (which would make the first fetch error). Read via refs so
      // this callback stays keyed only on the folder path — else it'd recreate,
      // and re-run its effect, on every filter change. Otherwise leave
      // selectedBranch alone: the default is "all branches" (null) and an
      // explicit pick is owned by the branch selector / restored per folder.
      const sel = selectedBranchRef.current
      if (
        sel &&
        !allBranches.local.includes(sel) &&
        !allBranches.remote.includes(sel)
      ) {
        setSelectedBranch(null)
        saveSelection(path, { branch: null, author: selectedAuthorRef.current })
      }
    } catch {
      // Silently ignore — branches dropdown won't appear
    }
  }, [folder?.path])

  // Fetch branches on mount and when git presence flips — the preflight
  // check in `git_list_all_branches` would short-circuit on non-git folders
  // anyway, but skipping the call saves an unnecessary round trip.
  useEffect(() => {
    if (!visible || !isGitRepo || notAGitRepo) return
    void refreshBranches()
  }, [visible, isGitRepo, notAGitRepo, refreshBranches])

  // Resolve the current user for the "me" quick-pick on mount / git-presence
  // flip (cheap; the git-events effect below also refreshes it).
  useEffect(() => {
    if (!isGitRepo || notAGitRepo) {
      setMeName(null)
      return
    }
    if (!visible) return
    void refreshCurrentUser()
  }, [visible, isGitRepo, notAGitRepo, refreshCurrentUser])

  // Load the per-folder recently-filtered authors when the folder changes.
  useEffect(() => {
    setRecentAuthors(folder?.path ? loadRecentAuthors(folder.path) : [])
  }, [folder?.path])

  const fetchLog = useCallback(
    async (options?: {
      inline?: boolean
      branch?: string | null
      force?: boolean
    }) => {
      const inline = options?.inline ?? false
      const force = options?.force ?? false
      const branch = options?.branch ?? selectedBranch
      if (!folder?.path) return
      const queryArgs = {
        limit: PAGE_SIZE,
        branch: branch ?? undefined,
        skip: 0,
        author: selectedAuthor ?? undefined,
        allBranches: branch === null,
        withFiles: false,
      }
      // 切回已缓存项目时优先同步展示旧快照（SWR），避免切回先清屏闪烁骨架屏。
      const cached = !force
        ? peekCachedGitLog(folder.path, queryArgs)
        : undefined
      if (cached) {
        setEntries(cached.entries)
        entriesRef.current = cached.entries
        const cachedMore = cached.has_more ?? cached.entries.length >= PAGE_SIZE
        setHasMore(cachedMore)
        hasMoreRef.current = cachedMore
        setLoading(false)
      }
      const useInline = inline || Boolean(cached)
      if (useInline) {
        setRefreshing(true)
      } else {
        setLoading(true)
      }
      setError(null)
      setNotAGitRepo(false)
      // New generation: this page-0 (re)load supersedes any in-flight loadMore
      // and blocks new appends (via fetchingRef) until it settles. It does NOT
      // touch loadingMoreRef — a superseded append still owns and releases its
      // own lock, so freeing it here could free a newer append's lock.
      const gen = ++logGenRef.current
      fetchingRef.current = true
      setLoadingMore(false)
      try {
        // selectedBranch === null → the default "all branches" view. Always
        // skip file stats (withFiles=false) for speed; a commit's files load
        // in the center overview it opens.
        const result = await loadCachedGitLog(folder.path, queryArgs, {
          force,
        })
        if (gen !== logGenRef.current) return
        setEntries(result.entries)
        entriesRef.current = result.entries
        const more = result.has_more ?? result.entries.length >= PAGE_SIZE
        setHasMore(more)
        hasMoreRef.current = more
      } catch (e) {
        if (gen !== logGenRef.current) return
        if (isNotAGitRepoError(e)) {
          setNotAGitRepo(true)
          // Workspace state will flip isGitRepo within the next watch flush;
          // clear entries so stale log data does not linger while we wait.
          setEntries([])
          entriesRef.current = []
          setHasMore(false)
          hasMoreRef.current = false
        } else {
          setError(toErrorMessage(e))
        }
      } finally {
        // Only the latest generation owns the UI. Clear BOTH mode flags (so an
        // inline refresh superseded by a full reload — or vice versa — can't
        // latch a spinner/skeleton) and reopen appends.
        if (gen === logGenRef.current) {
          fetchingRef.current = false
          setRefreshing(false)
          setLoading(false)
        }
      }
    },
    [folder?.path, selectedBranch, selectedAuthor]
  )

  useEffect(() => {
    setNotAGitRepo(false)
  }, [folder?.path])

  const handleRefresh = useCallback(() => {
    if (folder?.path) invalidateGitFolderCache(folder.path)
    void fetchLog({ inline: true, force: true })
    void refreshCurrentUser()
  }, [fetchLog, folder?.path, refreshCurrentUser])

  // Append the next page (older commits) via the backend `skip` offset. Reads
  // live length/flags from refs; a generation mismatch means a page-0 reload
  // (refresh / branch switch) superseded us, so the result is discarded.
  const loadMore = useCallback(async () => {
    if (!folder?.path) return
    // Bail while a page-0 (re)load is in flight — its result resets the list, so
    // the length captured here would request a wrong offset and drop commits.
    // Single-flight via loadingMoreRef; fetchLog never touches that lock, so this
    // call is its sole owner and releasing it below can't free a newer append.
    if (fetchingRef.current || loadingMoreRef.current || !hasMoreRef.current) {
      return
    }
    loadingMoreRef.current = true
    setLoadingMore(true)
    const gen = logGenRef.current
    const skip = entriesRef.current.length
    try {
      const result = await loadCachedGitLog(folder.path, {
        limit: PAGE_SIZE,
        branch: selectedBranch ?? undefined,
        skip,
        author: selectedAuthor ?? undefined,
        allBranches: selectedBranch === null,
        withFiles: false,
      })
      if (gen !== logGenRef.current) return
      const next = [...entriesRef.current, ...result.entries]
      entriesRef.current = next
      setEntries(next)
      const more = result.has_more ?? result.entries.length >= PAGE_SIZE
      hasMoreRef.current = more
      setHasMore(more)
    } catch {
      // Stop auto-paginating on error; the manual refresh retries from page 0.
      if (gen === logGenRef.current) {
        hasMoreRef.current = false
        setHasMore(false)
      }
    } finally {
      loadingMoreRef.current = false
      setLoadingMore(false)
    }
  }, [folder?.path, selectedBranch, selectedAuthor])

  // virtua reports the scroll offset each frame; fetch the next page once the
  // window nears the estimated end.
  const handleVirtuaScroll = useCallback(
    (offset: number) => {
      const handle = virtualizerRef.current
      if (
        !handle ||
        fetchingRef.current ||
        loadingMoreRef.current ||
        !hasMoreRef.current
      ) {
        return
      }
      if (offset + handle.viewportSize >= handle.scrollSize - LOAD_MORE_PX) {
        void loadMore()
      }
    },
    [loadMore]
  )

  const handleOpenNewBranchDialog = useCallback((entry: GitLogEntry) => {
    setNewBranchName("")
    setNewBranchTarget({
      fullHash: entry.full_hash,
      shortHash: entry.hash,
    })
  }, [])

  const handleCreateBranchFromCommit = useCallback(async () => {
    const name = newBranchName.trim()
    if (!folder?.path || !newBranchTarget || !name || creatingBranch) return

    setCreatingBranch(true)
    try {
      await gitNewBranch(folder.path, name, newBranchTarget.fullHash)
      setNewBranchTarget(null)
      setNewBranchName("")
      // Keep the "all branches" view; just refresh branch metadata (currentBranch
      // drives reset gating). The all-branches commit set is unchanged.
      await refreshBranches()
      toast.success(t("toasts.createdAndSwitchedNewBranch"), {
        description: t("toasts.newBranchFromCommit", {
          name,
          shortHash: newBranchTarget.shortHash,
        }),
      })
    } catch (error) {
      toast.error(t("toasts.createBranchFailed"), {
        description: toErrorMessage(error),
      })
    } finally {
      setCreatingBranch(false)
    }
  }, [
    creatingBranch,
    folder?.path,
    newBranchName,
    newBranchTarget,
    refreshBranches,
    t,
  ])

  const isResetAllowed = useMemo(() => {
    // Reset always targets the CURRENT branch. Allow it from the default
    // "all branches" view (selectedBranch === null) or when viewing the current
    // branch; only block while viewing a DIFFERENT specific branch.
    return (
      !!currentBranch &&
      (selectedBranch === null || currentBranch === selectedBranch)
    )
  }, [currentBranch, selectedBranch])

  const handleOpenResetDialog = useCallback((entry: GitLogEntry) => {
    setResetMode("mixed")
    setResetTarget({
      fullHash: entry.full_hash,
      shortHash: entry.hash,
      message: entry.message,
    })
  }, [])

  const handleResetCurrentBranchToCommit = useCallback(async () => {
    if (
      !folder?.path ||
      !currentBranch ||
      !resetTarget ||
      !isResetAllowed ||
      resetting
    ) {
      return
    }

    setResetting(true)
    try {
      await gitReset(folder.path, resetTarget.fullHash, resetMode)
      invalidateGitFolderCache(folder.path)
      await refreshBranches()
      await fetchLog({ inline: true })
      if (folder.id) {
        void emitEvent("folder://git-branch-changed", {
          folder_id: folder.id,
        })
      }
      toast.success(t("toasts.resetSuccess"), {
        description: t("toasts.resetSuccessDescription", {
          branch: currentBranch,
          shortHash: resetTarget.shortHash,
          mode: t(`dialogs.reset.modes.${resetMode}.label`),
        }),
      })
      setResetTarget(null)
      setResetMode("mixed")
    } catch (error) {
      toast.error(t("toasts.resetFailed"), {
        description: toErrorMessage(error),
      })
    } finally {
      setResetting(false)
    }
  }, [
    currentBranch,
    fetchLog,
    folder?.path,
    folder?.id,
    isResetAllowed,
    refreshBranches,
    resetMode,
    resetTarget,
    resetting,
    t,
  ])

  useEffect(() => {
    if (!folder?.path) return
    // Only fetch when workspaceState says we're in a git repo. When it flips
    // (user runs `git init` / deletes `.git` externally), this effect re-runs
    // and either re-fetches or clears the log to stay aligned with the other
    // workspace panels.
    if (!isGitRepo) {
      setNotAGitRepo(false)
      setEntries([])
      setError(null)
      setLoading(false)
      return
    }
    // 面板不可见时不发起网络请求，切回可见后再按 SWR 校验。
    if (!visible) return
    void fetchLog()
  }, [folder?.path, isGitRepo, fetchLog, visible])

  // 订阅 workspace-state 增量信封：收到 Git 变更事件时主动失效缓存，确保下次加载拿到最新提交。
  const subscribeWorkspaceEnvelopes = workspaceState.subscribeEnvelopes
  useEffect(() => {
    const path = folder?.path
    if (!path || !subscribeWorkspaceEnvelopes) return
    return subscribeWorkspaceEnvelopes(({ kind }) => {
      if (kind !== "git_delta" && kind !== "resync_hint") return
      invalidateGitFolderCache(path)
    })
  }, [folder?.path, subscribeWorkspaceEnvelopes])

  // What to run when a git event for the active folder arrives. Held in a ref so
  // the subscription effect below can depend only on `folder` — NOT on fetchLog /
  // refreshBranches / refreshCurrentUser, whose identities change on every branch
  // or author switch. Without this, each filter change would tear down and
  // re-register all three Tauri listeners (and widen the async-subscribe leak
  // window below); with it, the listeners persist across filter changes and
  // always call the latest fetchLog (current branch/author).
  const onGitEventRef = useRef<() => void>(() => {})
  useEffect(() => {
    onGitEventRef.current = () => {
      if (folder?.path) invalidateGitFolderCache(folder.path)
      if (!visible) return
      void refreshBranches()
      void refreshCurrentUser()
      void fetchLog({ inline: true })
    }
  }, [folder?.path, visible, refreshBranches, refreshCurrentUser, fetchLog])

  // Refresh branches & log on branch change, commit, or push. Keyed on the
  // numeric folder id (not the folder object) so a same-id object replacement
  // from the active-folder context can't churn the subscriptions or open a brief
  // window where a git event is missed. subscribe() is async (a Tauri IPC round
  // trip), so this effect can be cleaned up before a subscription resolves: the
  // `cancelled` flag both silences a callback that fires after cleanup and makes
  // a listener that RESOLVES after cleanup detach itself immediately, instead of
  // leaking a zombie whose unlisten fn would land in an array the cleanup already
  // walked (that zombie would keep firing stale-filter refetches on later events).
  const folderId = folder?.id ?? null
  useEffect(() => {
    if (folderId == null) return
    let cancelled = false
    const unlistens: (() => void)[] = []

    const events = [
      "folder://git-branch-changed",
      "folder://git-commit-succeeded",
      "folder://git-push-succeeded",
    ] as const

    events.forEach((eventName) => {
      subscribe<{ folder_id: number }>(eventName, (payload) => {
        if (cancelled || payload.folder_id !== folderId) return
        onGitEventRef.current()
      })
        .then((fn) => {
          if (cancelled) {
            fn()
            return
          }
          unlistens.push(fn)
        })
        .catch((err) => {
          console.error(`[GitLogTab] failed to listen ${eventName}:`, err)
        })
    })

    return () => {
      cancelled = true
      unlistens.forEach((fn) => fn())
    }
  }, [folderId])

  if (!folder) {
    return <AuxPanelNoFolderEmpty />
  }

  // `folderStale`: skeleton over the previous folder's commits while the deferred
  // render catches up to the switch (see the declaration above).
  if (loading || folderStale) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <LogHeader
          branchList={branchList}
          currentBranch={currentBranch}
          selectedBranch={selectedBranch}
          onBranchChange={handleBranchChange}
          onRefresh={handleRefresh}
          refreshing={loading || refreshing}
          meName={meName}
          recentAuthors={recentAuthors}
          selectedAuthor={selectedAuthor}
          folderPath={folder?.path ?? null}
          onAuthorChange={handleAuthorChange}
          onRemoveRecent={handleRemoveRecent}
          isMobile={isMobile}
        />
        <ScrollArea className="min-h-0 flex-1 px-3 py-3">
          <div className="space-y-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex gap-2.5">
                <Skeleton className="size-6 shrink-0 rounded-full" />
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-3/4" />
                  <Skeleton className="h-2.5 w-1/2" />
                  <Skeleton className="h-2.5 w-2/5" />
                </div>
              </div>
            ))}
          </div>
        </ScrollArea>
      </div>
    )
  }

  if (!isGitRepo || notAGitRepo) {
    return (
      <ScrollArea className="h-full px-3 py-3">
        <div className="flex flex-col items-center justify-center min-h-full gap-1 p-6 text-center">
          <GitBranch className="size-5 text-muted-foreground/60" aria-hidden />
          <p className="text-sm font-medium">{t("notAGitRepoTitle")}</p>
          <p className="text-xs text-muted-foreground">
            {t("notAGitRepoHint")}
          </p>
          {isGitRepo && (
            <Button
              variant="ghost"
              size="xs"
              className="mt-2"
              onClick={() => {
                void fetchLog()
              }}
            >
              {t("retry")}
            </Button>
          )}
        </div>
      </ScrollArea>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <LogHeader
        branchList={branchList}
        currentBranch={currentBranch}
        selectedBranch={selectedBranch}
        onBranchChange={handleBranchChange}
        onRefresh={handleRefresh}
        refreshing={loading || refreshing}
        meName={meName}
        recentAuthors={recentAuthors}
        selectedAuthor={selectedAuthor}
        folderPath={folder?.path ?? null}
        onAuthorChange={handleAuthorChange}
        onRemoveRecent={handleRemoveRecent}
        isMobile={isMobile}
      />
      {error ? (
        <ScrollArea className="min-h-0 flex-1 px-3 py-3">
          <div className="pt-1 text-xs text-destructive">
            <p>{error}</p>
            <Button
              variant="ghost"
              size="xs"
              className="mt-2"
              onClick={() => {
                void fetchLog()
              }}
            >
              {t("retry")}
            </Button>
          </div>
        </ScrollArea>
      ) : entries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-4">
          <p className="text-center text-xs text-muted-foreground">
            {t("noCommitsFound")}
          </p>
        </div>
      ) : (
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <ScrollArea
              className="min-h-0 flex-1"
              onViewportRef={handleViewportRef}
            >
              {/* Full-bleed, virtualized commit timeline: one continuous rail,
                  windowed by virtua bound to the OverlayScrollbars viewport.
                  Older pages load on demand as the scroll nears the end (see
                  handleVirtuaScroll), so the whole history stays reachable. */}
              {viewportEl ? (
                <Virtualizer
                  ref={virtualizerRef}
                  scrollRef={viewportRef}
                  data={entries}
                  itemSize={56}
                  bufferSize={400}
                  onScroll={handleVirtuaScroll}
                >
                  {(entry, index) => {
                    const commitDate = parseDate(entry.date)
                    const pushStatus = getPushStatusMeta(
                      entry.pushed,
                      pushStatusLabels
                    )
                    const PushStatusIcon = pushStatus.icon

                    return (
                      <div key={entry.full_hash}>
                        <ContextMenu>
                          <ContextMenuTrigger asChild>
                            {/* px-2 floats the row off both rims; the first row
                                adds pt-2 so its gap below the header matches the
                                8px side gaps. 侧栏只列提交，点击在中间阅读区打开
                                提交总览（信息 + 改动文件）；右键整行（含 padding）
                                出菜单。透明边框保持推送图标落在 13px 对齐线上。 */}
                            <div
                              className={cn(
                                "px-2 py-0.5",
                                index === 0 && "pt-2"
                              )}
                            >
                              <button
                                type="button"
                                className="group flex w-full items-start gap-2 rounded-lg border border-transparent px-1 py-2 text-left outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={() =>
                                  void openCommitDiff(
                                    entry.full_hash,
                                    undefined,
                                    entry.message
                                  )
                                }
                              >
                                {/* Push-status glyph leads the row — pushed /
                                      not-pushed / unknown, tinted by
                                      getPushStatusMeta. mt-0.5 centers it on the
                                      first message line. */}
                                <span
                                  className="mt-0.5 flex shrink-0"
                                  title={pushStatus.label}
                                  aria-label={pushStatus.label}
                                  role="img"
                                >
                                  <PushStatusIcon
                                    className={cn(
                                      "size-4",
                                      pushStatus.className
                                    )}
                                    aria-hidden
                                  />
                                </span>
                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                  {/* Dim by default, darken on hover/open
                                        (group = CommitHeader) instead of a hover
                                        background — widens the readable area.
                                        Single line: the subject. */}
                                  <p className="truncate text-[13px] font-medium leading-snug text-foreground/70 transition-colors group-hover:text-foreground group-data-[state=open]:text-foreground">
                                    {entry.message}
                                  </p>
                                  <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                                    <span className="min-w-0 truncate">
                                      {entry.author}
                                    </span>
                                    <span className="shrink-0 opacity-50">
                                      ·
                                    </span>
                                    <time
                                      className="shrink-0"
                                      dateTime={commitDate?.toISOString()}
                                      title={
                                        commitDate
                                          ? commitDate.toLocaleString()
                                          : entry.date
                                      }
                                    >
                                      {formatRelativeTime(entry.date, t)}
                                    </time>
                                    <LineCounts
                                      additions={entry.additions}
                                      deletions={entry.deletions}
                                    />
                                    {/* Short hash pinned to this line's end:
                                          a # glyph + the abbrev, no chip
                                          background. ms-auto (not ml-auto) so it
                                          stays on the trailing edge under RTL. */}
                                    <span
                                      className="ms-auto flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-primary/80"
                                      title={entry.full_hash}
                                    >
                                      <Hash className="size-2.5" aria-hidden />
                                      <code>{entry.hash}</code>
                                    </span>
                                  </div>
                                </div>
                              </button>
                            </div>
                          </ContextMenuTrigger>
                          <ContextMenuContent>
                            <ContextMenuItem
                              onSelect={() => {
                                handleOpenNewBranchDialog(entry)
                              }}
                            >
                              <GitBranchPlus className="h-3.5 w-3.5" />
                              {t("newBranch")}
                            </ContextMenuItem>
                            <ContextMenuItem
                              disabled={!isResetAllowed}
                              onSelect={() => {
                                handleOpenResetDialog(entry)
                              }}
                            >
                              <RotateCcw className="size-3.5" />
                              {t("resetToHere")}
                            </ContextMenuItem>
                            {!isResetAllowed && (
                              <ContextMenuItem disabled>
                                {t("resetDisabledReasonNotCurrentBranchView")}
                              </ContextMenuItem>
                            )}
                            <ContextMenuItem
                              onSelect={() => {
                                void fetchLog()
                              }}
                            >
                              <RefreshCw className="size-3.5" />
                              {tCommon("refresh")}
                            </ContextMenuItem>
                          </ContextMenuContent>
                        </ContextMenu>
                      </div>
                    )
                  }}
                </Virtualizer>
              ) : null}
              {loadingMore && (
                <div
                  className="flex items-center justify-center py-3"
                  aria-hidden
                >
                  <RefreshCw className="size-3.5 animate-spin text-muted-foreground" />
                </div>
              )}
            </ScrollArea>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem
              onSelect={() => {
                void fetchLog()
              }}
            >
              <RefreshCw className="size-3.5" />
              {tCommon("refresh")}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}

      <Dialog
        open={newBranchTarget !== null}
        onOpenChange={(open) => {
          if (!open && !creatingBranch) {
            setNewBranchTarget(null)
            setNewBranchName("")
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("dialogs.newBranchTitle")}</DialogTitle>
            <DialogDescription>
              {t("dialogs.newBranchDescription", {
                shortHash: newBranchTarget?.shortHash ?? "-",
              })}
            </DialogDescription>
          </DialogHeader>
          <Input
            placeholder={t("dialogs.branchNamePlaceholder")}
            value={newBranchName}
            onChange={(event) => setNewBranchName(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.nativeEvent.isComposing ||
                event.key === "Process" ||
                event.key !== "Enter"
              ) {
                return
              }
              void handleCreateBranchFromCommit()
            }}
            autoFocus
          />
          <DialogFooter>
            <Button
              variant="outline"
              disabled={creatingBranch}
              onClick={() => {
                setNewBranchTarget(null)
                setNewBranchName("")
              }}
            >
              {tCommon("cancel")}
            </Button>
            <Button
              disabled={!newBranchName.trim() || creatingBranch}
              onClick={() => {
                void handleCreateBranchFromCommit()
              }}
            >
              {tCommon("createAndSwitch")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={resetTarget !== null}
        onOpenChange={(open) => {
          if (!open && !resetting) {
            setResetTarget(null)
            setResetMode("mixed")
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("dialogs.reset.title")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-start gap-x-2 gap-y-1 text-xs">
              <span className="text-muted-foreground">
                {t("dialogs.reset.branchLabel")}
              </span>
              <code className="block min-w-0 break-all font-mono">
                {currentBranch ?? "-"}
              </code>
              <span className="text-muted-foreground">
                {t("dialogs.reset.targetLabel")}
              </span>
              <code className="block min-w-0 break-all font-mono">
                {resetTarget?.shortHash ?? "-"}
              </code>
              <span className="text-muted-foreground">
                {t("dialogs.reset.messageLabel")}
              </span>
              <p className="max-h-32 min-w-0 overflow-y-auto whitespace-pre-wrap break-words">
                {resetTarget?.message || "-"}
              </p>
            </div>

            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                {t("dialogs.reset.modeLabel")}
              </p>
              <RadioGroup
                value={resetMode}
                onValueChange={(value) => {
                  setResetMode(value as GitResetMode)
                }}
                className="space-y-2"
                disabled={resetting}
              >
                {(["soft", "mixed", "hard", "keep"] as const).map((mode) => {
                  const optionId = `git-reset-mode-${mode}`
                  return (
                    <label
                      key={mode}
                      htmlFor={optionId}
                      className="flex cursor-pointer items-start gap-2 rounded-md border border-border/60 p-2"
                    >
                      <RadioGroupItem
                        id={optionId}
                        value={mode}
                        className="mt-0.5"
                      />
                      <div className="min-w-0">
                        <p className="text-sm font-medium leading-tight">
                          {t(`dialogs.reset.modes.${mode}.label`)}
                        </p>
                        <p className="mt-0.5 whitespace-pre-line text-xs leading-relaxed text-muted-foreground">
                          {t(`dialogs.reset.modes.${mode}.description`)}
                        </p>
                      </div>
                    </label>
                  )
                })}
              </RadioGroup>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={resetting}
              onClick={() => {
                setResetTarget(null)
                setResetMode("mixed")
              }}
            >
              {tCommon("cancel")}
            </Button>
            <Button
              disabled={resetting || !isResetAllowed || !resetTarget}
              onClick={() => {
                void handleResetCurrentBranchToCommit()
              }}
            >
              {t("dialogs.reset.confirmButton")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
