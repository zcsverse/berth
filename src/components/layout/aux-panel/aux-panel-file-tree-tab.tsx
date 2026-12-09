"use client"

import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react"
import { startFileDrag } from "@/lib/platform"
import {
  Check,
  ChevronRight,
  File,
  FilePlus,
  Folder,
  FolderPlus,
  Loader2,
  Search,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { dismissToast, toast } from "@/lib/notify"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useAppUiStore } from "@/stores/app-ui-store"
import { createAndOpenFolderTerminal } from "@/lib/terminal/create-and-open-primary-terminal"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceStateStore } from "@/hooks/workspace/use-workspace-state-store"
import { type FlatFileEntry } from "@/hooks/workspace/use-file-tree"
import { findOwningFolder } from "@/lib/files/file-open-target"
import {
  pastePathsIntoPane,
  treeDropOverAt,
} from "@/hooks/workspace/file-tree-pane-drop"
import {
  copyEntryToClipboard,
  usePasteFileTreeEntry,
} from "@/hooks/workspace/use-paste-file-tree-entry"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
} from "@/components/layout/sidebar/sidebar-header"
import {
  useWorkspaceLayoutStore,
  type TreeDropOver,
} from "@/stores/workspace-layout-store"
import { AuxPanelNoFolderEmpty } from "@/components/layout/aux-panel/aux-panel-no-folder-empty"
import { WorkspaceDegradedBanner } from "@/components/layout/chrome/workspace-degraded-banner"
import {
  createFileTreeEntry,
  deleteFileTreeEntry,
  gitAddFiles,
  getFileTree,
  getGitBranch,
  gitListAllBranches,
  gitRollbackFile,
  listWorkspaceFiles,
  moveFileTreeEntry,
  readFilePreview,
  renameFileTreeEntry,
} from "@/lib/api"
import { isDesktop } from "@/lib/transport"
import { emitAttachFileToSession } from "@/lib/agent/session-attachment-events"
import {
  cssDropPoint,
  isOwnNativeDrag,
  markOwnNativeDrag,
  resolveFileTreeDropZone,
  elementAtDropPosition,
  writeFileTreeDragData,
  type FileTreeDragPayload,
} from "@/lib/files/file-tree-dnd"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { FileTreeNode, GitBranchList } from "@/lib/types"
import {
  getDirectoryGitDecoration,
  type GitFileDecoration,
} from "@/components/layout/file-tree/git-file-state"
import { parseGitmodulePaths } from "@/lib/git/gitmodules"
import {
  FileTree,
  FileTreeFolder,
  FileTreeFile,
} from "@/components/ai-elements/file-tree"
import {
  buildVisibleTreeRows,
  resolveTreeKeyboardAction,
} from "@/lib/files/file-tree-keyboard"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Skeleton } from "@/components/ui/skeleton"
import { joinFsPath } from "@/lib/files/path-utils"
import { pullDeviceFile, transferInto } from "@/lib/devices"
import { parseDeviceRef } from "@/lib/transport/device"
import {
  invalidateGitFolderCache,
  loadCachedGitStatus,
} from "@/lib/git/git-folder-cache"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"
import {
  applyLazyTreeOverrides,
  baseName,
  canMoveEntry,
  findDirectoryChildren,
  normalizeComparePath,
  parentDir,
  prefixFileTreeNodePaths,
} from "@/components/layout/file-tree/path-utils"
import { fileTreeStateCache } from "@/components/layout/file-tree/file-tree-state-cache"
import {
  DropDirContext,
  compactDragImagePng,
  PasteMenuItem,
  RenderNode,
  applyCompactDragImage,
  type FileActionTarget,
  type TreeDndHandlers,
} from "@/components/layout/file-tree/file-tree-node"
import {
  DIRECTORY_GIT_TREE_ROOT_PATH,
  buildDirectoryGitTree,
  collectDirectoryGitTreeExpandedPaths,
  collectDirectoryGitTreeLeafPaths,
  filterDirectoryGitCandidates,
  scopeGitStatusEntriesForDirectory,
  type DirectoryGitAction,
  type DirectoryGitCandidateEntry,
  type DirectoryGitTreeNode,
} from "@/components/layout/file-tree/directory-git-tree"

interface ExpandedDirectoryWatcherProps {
  absolutePath: string
  relativePath: string
  onChange: (relativePath: string) => void
}

// 每个未物化的已展开目录单独持有 paths-only stream：目录打开期间实时接收直接
// 子项变化，收起后组件卸载并释放 watcher，不把整棵项目树重新变成常驻递归监听。
function ExpandedDirectoryWatcher({
  absolutePath,
  relativePath,
  onChange,
}: ExpandedDirectoryWatcherProps) {
  const workspaceState = useWorkspaceStateStore(absolutePath, "paths")
  const subscribeEnvelopes = workspaceState.subscribeEnvelopes

  useEffect(() => {
    return subscribeEnvelopes(({ changed_paths, kind }) => {
      if (kind === "resync_hint" || changed_paths.length > 0) {
        onChange(relativePath)
      }
    })
  }, [onChange, relativePath, subscribeEnvelopes])

  return null
}

interface ExpandedDirectoryWatchersProps {
  rootPath: string
  expandedPaths: ReadonlySet<string>
  materializedTree: ReadonlyArray<FileTreeNode>
  onChange: (relativePath: string) => void
}

function ExpandedDirectoryWatchers({
  rootPath,
  expandedPaths,
  materializedTree,
  onChange,
}: ExpandedDirectoryWatchersProps) {
  const materializedDirectories = useMemo(() => {
    const paths = new Set<string>()
    const collect = (nodes: ReadonlyArray<FileTreeNode>) => {
      for (const node of nodes) {
        if (node.kind !== "dir") continue
        paths.add(normalizeComparePath(node.path))
        collect(node.children)
      }
    }
    collect(materializedTree)
    return paths
  }, [materializedTree])

  return (
    <>
      {Array.from(expandedPaths)
        .filter(
          (relativePath) =>
            Boolean(relativePath) &&
            !materializedDirectories.has(normalizeComparePath(relativePath))
        )
        .map((relativePath) => (
          <ExpandedDirectoryWatcher
            key={relativePath}
            absolutePath={joinFsPath(rootPath, relativePath)}
            relativePath={relativePath}
            onChange={onChange}
          />
        ))}
    </>
  )
}

interface FileTreeTabProps {
  hideSearch?: boolean
  searchQuery?: string
  onSearchQueryChange?: (query: string) => void
}

export function FileTreeTab({
  hideSearch = false,
  searchQuery,
  onSearchQueryChange,
}: FileTreeTabProps) {
  const t = useTranslations("Folder.fileTreeTab")
  const tCommon = useTranslations("Folder.common")
  const tSearch = useTranslations("Folder.search")
  const tTerminal = useTranslations("Folder.terminal")
  const pendingRevealPath = useAppUiStore((state) => state.pendingRevealPath)
  const consumePendingRevealPath = useAppUiStore(
    (state) => state.consumePendingRevealPath
  )
  const revealInFileTree = useAppUiStore((state) => state.revealInFileTree)
  // Defer the folder so a cross-folder conversation-tab switch commits first and
  // this tab's heavy tree rebuild (remount, applyLazyTreeOverrides, per-row
  // ContextMenus) runs in a non-blocking transition a frame later instead of
  // janking the switch. All path-keyed work (store subscription, <FileTree key>,
  // fetch effects) rides the deferred folder; same-path metadata churn is a
  // no-op since the tree derives from the store snapshot, not folder identity.
  const { activeFolder } = useActiveFolder()
  const folder = useDeferredValue(activeFolder)
  // True while the deferred render lags a cross-folder switch. During that gap we
  // render the loading skeleton (below) instead of the PREVIOUS folder's tree:
  // besides keeping the heavy rebuild off the switch commit, unmounting those
  // rows closes any open row ContextMenu (which portals outside this subtree) so
  // a click can't route an opener to the NEW active folder (openers default to it
  // when folderId is omitted — see resolveTargetFolder) and open/diff a
  // same-named file under the wrong folder. Also gates the reveal effect below.
  // Clears the instant the deferred render catches up.
  const folderStale = activeFolder?.id !== folder?.id
  const folderId = folder?.id
  const [localFileSearchQuery, setLocalFileSearchQuery] = useState("")
  const fileSearchQuery = searchQuery ?? localFileSearchQuery
  const setFileSearchQuery = useCallback(
    (query: string) => {
      if (onSearchQueryChange) onSearchQueryChange(query)
      else setLocalFileSearchQuery(query)
    },
    [onSearchQueryChange]
  )
  const fileSearchActive = fileSearchQuery.trim().length > 0
  const [filteredFileSearchResults, setFilteredFileSearchResults] = useState<
    FlatFileEntry[]
  >([])
  const [fileSearchLoading, setFileSearchLoading] = useState(false)
  const [fileSearchRev, setFileSearchRev] = useState(0)
  const resetFileSearch = useCallback(() => {
    setFilteredFileSearchResults([])
    setFileSearchRev((rev) => rev + 1)
  }, [])

  // 搜索下沉到 Rust 侧：只取 Top 100 命中结果，避免把整棵工作区数万条文件经网络拉到前端过滤。
  useEffect(() => {
    const trimmed = fileSearchQuery.trim()
    const folderPath = folder?.path
    if (!trimmed || !folderPath) {
      setFilteredFileSearchResults([])
      setFileSearchLoading(false)
      return
    }
    let canceled = false
    setFileSearchLoading(true)
    const timer = window.setTimeout(() => {
      void listWorkspaceFiles(folderPath, { query: trimmed, limit: 100 })
        .then((files) => {
          if (canceled) return
          setFilteredFileSearchResults(
            files.map((f) => ({
              name: f.name,
              relativePath: f.path,
              kind: f.kind,
              lowerPath: f.path.toLowerCase(),
              lowerName: f.name.toLowerCase(),
            }))
          )
        })
        .catch(() => {
          if (!canceled) setFilteredFileSearchResults([])
        })
        .finally(() => {
          if (!canceled) setFileSearchLoading(false)
        })
    }, 100)
    return () => {
      canceled = true
      window.clearTimeout(timer)
    }
  }, [fileSearchQuery, fileSearchRev, folder?.path])

  useEffect(() => {
    // Search results belong to the folder currently shown by the deferred tree.
    // Clear the query and cache when that folder changes instead of briefly
    // showing matches from the previous project.
    setFileSearchQuery("")
    resetFileSearch()
  }, [folder?.path, resetFileSearch, setFileSearchQuery])

  const activeFilePath = useWorkspaceFileStore((state) => {
    const active = state.fileTabs.find(
      (tab) => tab.id === state.activeFileTabId
    )
    return active?.path ?? null
  })
  const { closeFileTab, openBranchDiff, openFilePreview, openWorkingTreeDiff } =
    useWorkspaceRuntimeActions()
  // File tab paths are absolute; the tree's node paths are relative to
  // THIS panel's folder — derive the relative form (undefined when the
  // active file lives outside this folder, which correctly unselects).
  const selectedTreePath = useMemo(() => {
    if (!activeFilePath || !folder) return undefined
    return (
      findOwningFolder(activeFilePath, [{ id: folder.id, path: folder.path }])
        ?.relPath ?? undefined
    )
  }, [activeFilePath, folder])
  // ponytail: 目录树只有 full 流给（树与 git 扫描绑在一起），浏览参考目录期间它也跑 git 扫描；
  // 不浏览就不监视。要彻底不扫 git，后端得拆出「只要树」的模式。
  const workspaceState = useWorkspaceStateStore(folder?.path ?? null)
  const [nodes, setNodes] = useState<FileTreeNode[]>([])
  // The row the user last clicked (file OR directory). Drives the tree's
  // selection highlight so a clicked directory looks focused too — the active
  // *file* alone (selectedTreePath) can't, since directories are never opened.
  // Kept in sync with the externally-active file by the effect below.
  const [focusedTreePath, setFocusedTreePath] = useState<string | undefined>(
    undefined
  )
  // The tree's single roving-focus host. Keyboard navigation keeps DOM focus
  // here — not on individual rows, which unmount on lazy-load / git refresh and
  // would strand focus — and drives the active row via `focusedTreePath` +
  // aria-activedescendant.
  const treeContainerRef = useRef<HTMLDivElement>(null)
  const [gitStatusByPath, setGitStatusByPath] = useState<Map<string, string>>(
    new Map()
  )
  const [gitEnabled, setGitEnabled] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [renameTarget, setRenameTarget] = useState<FileActionTarget | null>(
    null
  )
  const [renameValue, setRenameValue] = useState("")
  const [renaming, setRenaming] = useState(false)
  const [createParentPath, setCreateParentPath] = useState<string | null>(null)
  const [createKind, setCreateKind] = useState<"file" | "dir">("file")
  const [createName, setCreateName] = useState("")
  const [creating, setCreating] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<FileActionTarget | null>(
    null
  )
  const [deleting, setDeleting] = useState(false)
  const [rollbackTarget, setRollbackTarget] = useState<FileActionTarget | null>(
    null
  )
  const [rollingBack, setRollingBack] = useState(false)
  const [compareTarget, setCompareTarget] = useState<FileActionTarget | null>(
    null
  )
  const [directoryGitActionType, setDirectoryGitActionType] =
    useState<DirectoryGitAction | null>(null)
  const [directoryGitActionTarget, setDirectoryGitActionTarget] =
    useState<FileActionTarget | null>(null)
  const [directoryGitCandidates, setDirectoryGitCandidates] = useState<
    DirectoryGitCandidateEntry[]
  >([])
  const [directoryGitSelectedPaths, setDirectoryGitSelectedPaths] = useState<
    Set<string>
  >(new Set())
  const [directoryGitExpandedPaths, setDirectoryGitExpandedPaths] = useState<
    Set<string>
  >(new Set([DIRECTORY_GIT_TREE_ROOT_PATH]))
  const [directoryGitLoading, setDirectoryGitLoading] = useState(false)
  const [directoryGitSubmitting, setDirectoryGitSubmitting] = useState(false)
  const [directoryGitError, setDirectoryGitError] = useState<string | null>(
    null
  )
  const [compareBranchFilter, setCompareBranchFilter] = useState("")
  const [compareCurrentBranch, setCompareCurrentBranch] = useState<
    string | null
  >(null)
  const [compareBranchList, setCompareBranchList] = useState<GitBranchList>({
    local: [],
    remote: [],
    worktree_branches: [],
  })
  const [compareBranchLoading, setCompareBranchLoading] = useState(false)
  const [compareRecentOpen, setCompareRecentOpen] = useState(true)
  const [compareLocalOpen, setCompareLocalOpen] = useState(false)
  const [compareRemoteOpen, setCompareRemoteOpen] = useState(false)
  const [comparing, setComparing] = useState(false)
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => new Set()
  )
  const [gitSubmodulePaths, setGitSubmodulePaths] = useState<Set<string>>(
    new Set()
  )
  const filePathSetRef = useRef<Set<string>>(new Set())
  // Request generation for async dialog loaders: bumped on every folder switch so
  // a folder-A `gitStatus` / branch fetch still in flight can't write into (or
  // close) a dialog the user has since reopened under folder B.
  const loadGenRef = useRef(0)
  const previousExpandedPathsRef = useRef<Set<string>>(new Set())
  const lazyLoadedChildrenByPathRef = useRef<Map<string, FileTreeNode[]>>(
    new Map()
  )
  const lazyLoadingDirPathsRef = useRef<Set<string>>(new Set())
  const pendingLazyReloadPathsRef = useRef<Set<string>>(new Set())
  const loadDirectoryChildrenRef = useRef<
    ((dirPath: string) => Promise<void>) | null
  >(null)
  const expandedPathsRef = useRef<Set<string>>(new Set())
  const workspaceTreeRef = useRef<FileTreeNode[]>([])
  const activeFolderPathRef = useRef<string | null>(null)
  // The node currently being dragged (set on dragstart, cleared on drop/cancel).
  // Held in a ref so drop targets can validate a hover during `dragover`, where
  // the drag's dataTransfer payload is not readable.
  const dragSourceRef = useRef<{
    relPath: string
    kind: "file" | "dir"
    parentDir: string
  } | null>(null)
  // Desktop-only: true once our drag has ended but its source is still retained
  // for the trailing native DRAG_DROP (which arrives after `dragend`). The next
  // drag to *enter* the webview evicts the retained source so an unrelated
  // (also path-less) foreign drop can't replay a cancelled tree drag.
  const dragEndedRef = useRef(false)
  // 拖动中的合法放置目录（相对路径；"" = 根），经 DropDirContext 广播给各行高亮；没有落点时为 null。
  const [dropDir, setDropDir] = useState<string | null>(null)
  // 当前原生拖动是不是系统文件（带路径）；打开的是不是对方项目（Tauri 监听只订一次，按 ref 读）。
  const osDragRef = useRef(false)
  const deviceRootRef = useRef(false)
  useEffect(() => {
    deviceRootRef.current = Boolean(folder?.path && parseDeviceRef(folder.path))
  }, [folder?.path])

  useEffect(() => {
    const prevPath = activeFolderPathRef.current
    const nextPath = folder?.path ?? null
    if (prevPath && prevPath !== nextPath) {
      fileTreeStateCache.save(prevPath, {
        expandedPaths: expandedPathsRef.current,
        lazyLoadedChildrenByPath: lazyLoadedChildrenByPathRef.current,
      })
    }
    activeFolderPathRef.current = nextPath
    lazyLoadingDirPathsRef.current.clear()
    pendingLazyReloadPathsRef.current.clear()

    const cached = nextPath ? fileTreeStateCache.get(nextPath) : undefined
    if (cached) {
      expandedPathsRef.current = cached.expandedPaths
      previousExpandedPathsRef.current = new Set(cached.expandedPaths)
      lazyLoadedChildrenByPathRef.current = cached.lazyLoadedChildrenByPath
      setExpandedPaths(cached.expandedPaths)
      setNodes(
        applyLazyTreeOverrides(
          workspaceTreeRef.current,
          lazyLoadedChildrenByPathRef.current
        )
      )
    } else {
      const empty = new Set<string>()
      expandedPathsRef.current = empty
      previousExpandedPathsRef.current = new Set()
      lazyLoadedChildrenByPathRef.current = new Map()
      setExpandedPaths(empty)
    }
  }, [folder?.path])

  // 组件卸载时保存当前工作区的展开态与懒加载缓存，切回文件树面板时可直接恢复。
  useEffect(() => {
    return () => {
      const currentPath = activeFolderPathRef.current
      if (!currentPath) return
      fileTreeStateCache.save(currentPath, {
        expandedPaths: expandedPathsRef.current,
        lazyLoadedChildrenByPath: lazyLoadedChildrenByPathRef.current,
      })
    }
  }, [])

  // Derive the tree's focus from the externally-active file: opening a file from
  // another surface (search, a file tab) — or clicking one here, which opens it —
  // highlights that row, and clearing the active file (closing it, or switching
  // to one outside this folder) clears the highlight. Unconditional so the
  // `undefined` case clears too — a guard would strand a stale file highlight.
  // Clicking a *directory* changes neither dependency, so a directory focus set
  // by handleTreeSelect survives until the active file next changes. Keyed on
  // folder?.path too, so a folder switch re-derives (or clears) focus.
  useEffect(() => {
    setFocusedTreePath(selectedTreePath)
  }, [selectedTreePath, folder?.path])

  // Handle pending reveal path: expand all ancestor directories once tree is loaded
  const hasNodes = nodes.length > 0
  useEffect(() => {
    // Skip while the deferred tree still lags the active folder — consuming the
    // reveal now would expand it against the PREVIOUS folder's tree (a no-op that
    // drops the request). Re-runs once folderStale clears on the settled tree.
    if (!pendingRevealPath || !hasNodes || folderStale) return
    consumePendingRevealPath()
    setExpandedPaths((prev) => {
      const next = new Set(prev)
      let idx = pendingRevealPath.indexOf("/")
      while (idx !== -1) {
        next.add(pendingRevealPath.slice(0, idx))
        idx = pendingRevealPath.indexOf("/", idx + 1)
      }
      next.add(pendingRevealPath)
      return next
    })
  }, [pendingRevealPath, consumePendingRevealPath, hasNodes, folderStale])

  const fetchTree = useCallback(async () => {
    if (!folder?.path) {
      setNodes([])
      setGitStatusByPath(new Map())
      setGitEnabled(false)
      setLoading(false)
      setError(null)
      return
    }

    // Drop the lazy-load override cache so the fresh snapshot is not
    // masked by stale children (e.g. after deletes / renames / rollbacks
    // or files the agent just created). Reading expanded paths via a ref
    // keeps fetchTree's identity stable across expand/collapse so
    // downstream memoization is not invalidated on every tree interaction.
    const pathsToReload = Array.from(expandedPathsRef.current)
    lazyLoadedChildrenByPathRef.current.clear()
    fileTreeStateCache.invalidateLazyChildren(folder.path)
    await workspaceState.requestResync("manual_refresh")
    // Re-hydrate children for directories beyond WORKSPACE_TREE_MAX_DEPTH
    // that are still expanded — the backend snapshot does not include them.
    const loader = loadDirectoryChildrenRef.current
    if (loader) {
      for (const path of pathsToReload) {
        void loader(path)
      }
    }
  }, [folder?.path, workspaceState])

  // Tree updates are the only source that should cause a full setNodes.
  // applyLazyTreeOverrides rebuilds every directory node object, which forces
  // React to re-render the entire tree. Keeping this effect narrow avoids
  // wasted work on health / seq / error / git transitions that don't touch
  // the tree shape (e.g. the intermediate "resyncing" patch during a refresh).
  useEffect(() => {
    workspaceTreeRef.current = workspaceState.tree
    setNodes(
      applyLazyTreeOverrides(
        workspaceState.tree,
        lazyLoadedChildrenByPathRef.current
      )
    )
  }, [folder?.path, workspaceState.tree])

  const hasGitmodules = useMemo(
    () =>
      nodes.some((node) => node.kind === "file" && node.path === ".gitmodules"),
    [nodes]
  )

  useEffect(() => {
    let canceled = false
    setGitSubmodulePaths(new Set())
    if (!folder?.path || !hasGitmodules) return

    void readFilePreview(folder.path, ".gitmodules")
      .then((result) => {
        if (!canceled) setGitSubmodulePaths(parseGitmodulePaths(result.content))
      })
      .catch(() => {
        // 子模块装饰不是主路径；配置暂时不可读时保持普通目录显示。
      })

    return () => {
      canceled = true
    }
  }, [folder?.path, hasGitmodules])

  useEffect(() => {
    const nextStatusByPath = new Map<string, string>()
    for (const entry of workspaceState.git) {
      nextStatusByPath.set(entry.path, entry.status)
    }
    setGitStatusByPath(nextStatusByPath)
    setGitEnabled(true)
  }, [workspaceState.git])

  useEffect(() => {
    setLoading(
      workspaceState.health === "resyncing" && workspaceState.seq === 0
    )
    setError(workspaceState.health === "degraded" ? workspaceState.error : null)
  }, [workspaceState.error, workspaceState.health, workspaceState.seq])

  const loadDirectoryChildren = useCallback(
    async (dirPath: string) => {
      const rootPath = folder?.path
      if (!rootPath) return
      const normalizedDirPath = normalizeComparePath(dirPath)
      if (!normalizedDirPath) return
      if (lazyLoadedChildrenByPathRef.current.has(normalizedDirPath)) return
      if (lazyLoadingDirPathsRef.current.has(normalizedDirPath)) {
        // 文件变化发生在目录首次加载完成前，等当前读取结束后再补一次。
        pendingLazyReloadPathsRef.current.add(normalizedDirPath)
        return
      }

      // Check the backend tree (source of truth), not the rendered `nodes`.
      // `nodes` carries stale lazy-cache overrides that don't invalidate
      // until a tree_replace delta arrives — but for directories beyond
      // WORKSPACE_TREE_MAX_DEPTH the backend never emits tree_replace for
      // changes inside them (their children are not in tree_snapshot, so
      // the refreshed tree compares equal to the old one). Checking
      // `nodes` would cause fetchTree's forced reload to short-circuit on
      // the stale override and miss deletions / creations in deep dirs.
      const existingChildren = findDirectoryChildren(
        workspaceTreeRef.current,
        normalizedDirPath
      )
      if (existingChildren && existingChildren.length > 0) {
        return
      }

      lazyLoadingDirPathsRef.current.add(normalizedDirPath)
      try {
        const subtree = await getFileTree(
          joinFsPath(rootPath, normalizedDirPath),
          1
        )
        // 请求在途期间若已切换到其他工作区，丢弃过期结果避免串台。
        if (activeFolderPathRef.current !== rootPath) return
        const prefixed = prefixFileTreeNodePaths(subtree, normalizedDirPath)
        lazyLoadedChildrenByPathRef.current.set(normalizedDirPath, prefixed)
        setNodes((prev) =>
          applyLazyTreeOverrides(prev, lazyLoadedChildrenByPathRef.current)
        )
      } catch {
        // Ignore lazy load failures and keep current collapsed/empty state.
      } finally {
        if (activeFolderPathRef.current === rootPath) {
          lazyLoadingDirPathsRef.current.delete(normalizedDirPath)
          if (
            pendingLazyReloadPathsRef.current.delete(normalizedDirPath) &&
            expandedPathsRef.current.has(normalizedDirPath)
          ) {
            queueMicrotask(() => {
              lazyLoadedChildrenByPathRef.current.delete(normalizedDirPath)
              void loadDirectoryChildren(normalizedDirPath)
            })
          }
        }
      }
    },
    [folder?.path]
  )

  const handleExpandedDirectoryChange = useCallback(
    (dirPath: string) => {
      const normalizedDirPath = normalizeComparePath(dirPath)
      if (!normalizedDirPath) return
      lazyLoadedChildrenByPathRef.current.delete(normalizedDirPath)
      void loadDirectoryChildren(normalizedDirPath)
    },
    [loadDirectoryChildren]
  )

  useEffect(() => {
    loadDirectoryChildrenRef.current = loadDirectoryChildren
  }, [loadDirectoryChildren])

  useEffect(() => {
    expandedPathsRef.current = expandedPaths
  }, [expandedPaths])

  // Subscribe to workspace envelopes to invalidate lazy-loaded overrides for
  // directories beyond WORKSPACE_TREE_MAX_DEPTH. Those directories are never
  // reflected in the backend's depth-2 tree_snapshot, so changes inside them
  // don't emit a tree_replace delta — the frontend has to target invalidation
  // by matching each `changed_paths` entry against its cached ancestors.
  // The backend already debounces raw FS events (300ms / 1.5s max), so we only
  // need a microtask hop here to merge paths that hit the same cached
  // ancestor within one envelope (or any synchronous burst of envelopes).
  const subscribeWorkspaceEnvelopes = workspaceState.subscribeEnvelopes
  useEffect(() => {
    if (!subscribeWorkspaceEnvelopes) return

    const pendingPaths = new Set<string>()
    let flushScheduled = false
    let disposed = false

    const flushPending = () => {
      flushScheduled = false
      if (disposed || pendingPaths.size === 0) return
      const paths = Array.from(pendingPaths)
      pendingPaths.clear()

      const loader = loadDirectoryChildrenRef.current
      const cache = lazyLoadedChildrenByPathRef.current
      const invalidated = new Set<string>()

      for (const changed of paths) {
        const normalized = normalizeComparePath(changed)
        if (!normalized) continue
        // When the changed path is itself a cached directory (FS events
        // that report the directory directly, e.g. a rename or a dir-level
        // notification), its own entry is stale — invalidate it.
        if (cache.has(normalized)) {
          invalidated.add(normalized)
        }
        // Independently of the above, walk up to the nearest cached
        // ancestor: the ancestor's children listing may also be stale
        // (a child was added, removed, or renamed). Without this, cases
        // where both a parent and child are cached leave the parent
        // holding a ghost reference to the old child.
        let cursor = normalized
        while (cursor.length > 0) {
          const slash = cursor.lastIndexOf("/")
          const parent = slash === -1 ? "" : cursor.slice(0, slash)
          if (parent.length === 0) break
          if (cache.has(parent)) {
            invalidated.add(parent)
            break
          }
          cursor = parent
        }
      }

      if (invalidated.size === 0) return
      for (const path of invalidated) {
        cache.delete(path)
      }
      if (!loader) return
      // Skip refetching directories that are no longer expanded — their
      // cleared cache will be re-hydrated on the next expansion via the
      // expandedPaths effect. This avoids spurious getFileTree traffic
      // for collapsed branches under bursty FS activity.
      const expanded = expandedPathsRef.current
      for (const path of invalidated) {
        if (!expanded.has(path)) continue
        void loader(path)
      }
    }

    const unsubscribe = subscribeWorkspaceEnvelopes(({ changed_paths }) => {
      if (!changed_paths || changed_paths.length === 0) return
      for (const path of changed_paths) {
        pendingPaths.add(path)
      }
      if (flushScheduled) return
      flushScheduled = true
      queueMicrotask(flushPending)
    })

    return () => {
      disposed = true
      unsubscribe()
      pendingPaths.clear()
    }
  }, [subscribeWorkspaceEnvelopes])

  useEffect(() => {
    const previousExpanded = previousExpandedPathsRef.current
    for (const path of expandedPaths) {
      if (previousExpanded.has(path)) continue
      void loadDirectoryChildren(path)
    }
    previousExpandedPathsRef.current = new Set(expandedPaths)
  }, [expandedPaths, folder?.path, loadDirectoryChildren])

  const filePathSet = useMemo(() => {
    const paths = new Set<string>()
    const collect = (items: FileTreeNode[]) => {
      for (const item of items) {
        if (item.kind === "file") {
          paths.add(item.path)
        } else {
          collect(item.children)
        }
      }
    }
    collect(nodes)
    return paths
  }, [nodes])

  const dirChildrenByPath = useMemo(() => {
    const next = new Map<string, FileTreeNode[]>()
    next.set("", nodes)

    const collect = (items: FileTreeNode[]) => {
      for (const item of items) {
        if (item.kind !== "dir") continue
        next.set(item.path, item.children)
        collect(item.children)
      }
    }

    collect(nodes)
    return next
  }, [nodes])

  useEffect(() => {
    filePathSetRef.current = filePathSet
  }, [filePathSet])

  const gitChangedDirPaths = useMemo(() => {
    const dirs = new Set<string>()
    for (const filePath of gitStatusByPath.keys()) {
      let current = filePath
      // Walk up the path collecting all parent directories
      while (true) {
        const slashIdx = current.lastIndexOf("/")
        const backslashIdx = current.lastIndexOf("\\")
        const splitIdx = Math.max(slashIdx, backslashIdx)
        if (splitIdx <= 0) break
        current = current.slice(0, splitIdx)
        dirs.add(current)
      }
    }
    return dirs
  }, [gitStatusByPath])

  // Directories that are entirely untracked (from git status -unormal)
  const untrackedDirPaths = useMemo(() => {
    const dirs = new Set<string>()
    for (const [path, status] of gitStatusByPath.entries()) {
      if (status.trim() === "??") {
        // Check if this path is a directory in the file tree
        if (dirChildrenByPath.has(path)) {
          dirs.add(path)
        }
      }
    }
    return dirs
  }, [gitStatusByPath, dirChildrenByPath])

  const directoryGitDecorations = useMemo(() => {
    const statusesByDirectory = new Map<string, string[]>()
    for (const [filePath, status] of gitStatusByPath) {
      if (dirChildrenByPath.has(filePath)) {
        statusesByDirectory.set(filePath, [status])
      }
      let current = filePath
      while (true) {
        const splitIdx = Math.max(
          current.lastIndexOf("/"),
          current.lastIndexOf("\\")
        )
        if (splitIdx <= 0) break
        current = current.slice(0, splitIdx)
        const statuses = statusesByDirectory.get(current) ?? []
        statuses.push(status)
        statusesByDirectory.set(current, statuses)
      }
    }
    const decorations = new Map<string, GitFileDecoration>()
    for (const [path, statuses] of statusesByDirectory) {
      const decoration = getDirectoryGitDecoration(statuses)
      if (decoration) decorations.set(path, decoration)
    }
    return decorations
  }, [dirChildrenByPath, gitStatusByPath])

  const handleTreeSelect = useCallback(
    (path: string) => {
      // Focus any clicked row (file or directory); only files open a preview.
      setFocusedTreePath(path)
      // Home keyboard focus to the stable container so arrow keys work right
      // after a click, and a later re-render can't strand DOM focus on the
      // clicked row (which may unmount on lazy-load / git refresh).
      treeContainerRef.current?.focus({ preventScroll: true })
      if (!filePathSet.has(path)) return
      if (folderId == null) return
      // 手机上盖住主区的面板由运行时打开文件时收起（revealMainArea）。
      void openFilePreview(path, { folderId })
    },
    [filePathSet, folderId, openFilePreview]
  )

  const handleFileSearchSelect = useCallback(
    (entry: FlatFileEntry) => {
      setFileSearchQuery("")
      resetFileSearch()

      if (entry.kind === "dir") {
        revealInFileTree(entry.relativePath)
        return
      }

      const lastSlash = entry.relativePath.lastIndexOf("/")
      if (lastSlash > 0) {
        revealInFileTree(entry.relativePath.slice(0, lastSlash))
      }
      if (folderId == null) return
      void openFilePreview(entry.relativePath, { folderId })
    },
    [
      folderId,
      openFilePreview,
      resetFileSearch,
      revealInFileTree,
      setFileSearchQuery,
    ]
  )

  // ─── File-tree keyboard navigation (IDEA-style project tree) ───
  // Flatten what is actually on screen (root + descendants of expanded dirs) so
  // arrow keys can move by visible row.
  const visibleTreeRows = useMemo(
    () => buildVisibleTreeRows(nodes, expandedPaths),
    [nodes, expandedPaths]
  )

  const expandTreePath = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      if (prev.has(path)) return prev
      const next = new Set(prev)
      next.add(path)
      return next
    })
  }, [])

  const collapseTreePath = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      if (!prev.has(path)) return prev
      const next = new Set(prev)
      next.delete(path)
      return next
    })
  }, [])

  const toggleTreePath = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  const focusTreeRow = useCallback((path: string) => {
    setFocusedTreePath(path)
    treeContainerRef.current?.focus({ preventScroll: true })
    // Navigation only ever lands on an already-mounted visible row, so scroll it
    // into view synchronously against the current DOM.
    const row = treeContainerRef.current?.querySelector<HTMLElement>(
      `[data-tree-row-path="${CSS.escape(path)}"]`
    )
    row?.scrollIntoView({ block: "nearest" })
  }, [])

  const handleCopyEntry = useCallback(
    (target: FileActionTarget) => {
      if (!folder?.path) return
      copyEntryToClipboard({
        absPath: joinFsPath(folder.path, target.path),
        name: target.name,
        kind: target.kind,
      })
      toast.success(t("toasts.copied", { name: target.name }))
    },
    [folder?.path, t]
  )

  const pasteEntry = usePasteFileTreeEntry()
  const handlePasteInto = useCallback(
    (destDir: string) => {
      if (!folder?.path) return
      void pasteEntry(folder.path, destDir).then((pasted) => {
        if (pasted === null) return
        if (destDir) {
          setExpandedPaths((prev) => new Set(prev).add(destDir))
        }
        setFocusedTreePath(pasted)
        void fetchTree()
      })
    },
    [fetchTree, folder?.path, pasteEntry]
  )

  const handleTreeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        (event.key === "c" || event.key === "v")
      ) {
        const row = visibleTreeRows.find(
          (item) => item.path === focusedTreePath
        )
        if (event.key === "c") {
          if (!row) return
          event.preventDefault()
          handleCopyEntry({
            kind: row.kind,
            path: row.path,
            name: row.path.split("/").pop() ?? row.path,
          })
        } else {
          event.preventDefault()
          handlePasteInto(
            !row ? "" : row.kind === "dir" ? row.path : parentDir(row.path)
          )
        }
        return
      }
      const action = resolveTreeKeyboardAction(
        event.key,
        visibleTreeRows,
        focusedTreePath
      )
      if (!action) return
      // We own this key — stop the scroll area from also scrolling on it.
      event.preventDefault()
      switch (action.kind) {
        case "focus":
          focusTreeRow(action.path)
          break
        case "expand":
          expandTreePath(action.path)
          break
        case "collapse":
          collapseTreePath(action.path)
          break
        case "toggle":
          toggleTreePath(action.path)
          break
        case "open":
          focusTreeRow(action.path)
          if (folderId != null) {
            void openFilePreview(action.path, { folderId })
          }
          break
        case "noop":
          break
      }
    },
    [
      visibleTreeRows,
      focusedTreePath,
      focusTreeRow,
      expandTreePath,
      collapseTreePath,
      toggleTreePath,
      folderId,
      openFilePreview,
      handleCopyEntry,
      handlePasteInto,
    ]
  )

  // ─── File-tree drag & drop (move within tree / drop into composer) ───
  const handleMoveEntry = useCallback(
    async (sourcePath: string, destDir: string) => {
      const rootPath = folder?.path
      if (!rootPath) return
      try {
        await moveFileTreeEntry(rootPath, sourcePath, destDir)
        const sourceAbs = joinFsPath(rootPath, sourcePath)
        const tabsToClose = useWorkspaceFileStore
          .getState()
          .fileTabs.filter(
            (tab) =>
              tab.kind === "file" &&
              tab.path &&
              (tab.path === sourceAbs || tab.path.startsWith(`${sourceAbs}/`))
          )
        for (const tab of tabsToClose) {
          void closeFileTab(tab.id)
        }
        // Reveal the destination so the moved entry is visible after the tree
        // refreshes (its ancestors are already expanded — it was a drop target).
        if (destDir) {
          setExpandedPaths((prev) => {
            if (prev.has(destDir)) return prev
            const next = new Set(prev)
            next.add(destDir)
            return next
          })
        }
        await fetchTree()
      } catch (error) {
        toast.error(t("toasts.moveFailed"), {
          description: toErrorMessage(error),
        })
      }
    },
    [closeFileTab, folder?.path, fetchTree, t]
  )

  // 对方文件拖到系统文件管理器：系统拖动要本机文件，所以先拉到缓存，鼠标还按着就发起拖动。
  // 大文件松手早了：拉完提示再拖一次（缓存命中，立刻开始）。
  const dragDeviceFileOut = useCallback(
    async (deviceId: number, source: string, node: FileTreeNode) => {
      // 取文件期间松手就不再发起拖动；拖动开始后松手由 GTK 接管，页面收不到 mouseup。
      let released = false
      const onRelease = () => {
        released = true
      }
      window.addEventListener("mouseup", onRelease, { once: true })
      let cancel: (() => void) | null = null
      let pullingAlert: string | null = null
      const slow = window.setTimeout(() => {
        pullingAlert = toast.info(
          t("toasts.pullingFromDevice", { name: node.name }),
          {
            action: {
              label: tCommon("cancel"),
              onClick: () => cancel?.(),
            },
          }
        )
      }, 800)
      try {
        let local: string | null
        try {
          local = await pullDeviceFile(deviceId, source, (stop) => {
            cancel = stop
          })
        } finally {
          window.clearTimeout(slow)
          if (pullingAlert) dismissToast(pullingAlert)
          window.removeEventListener("mouseup", onRelease)
        }
        if (!local) return
        if (released) {
          toast.success(t("toasts.pulledDragAgain", { name: node.name }))
          return
        }
        // 放回窗口里仍按树内拖动提交（移动、放进输入框），见 commitDesktopDrop。
        dragSourceRef.current = {
          relPath: node.path,
          kind: "file",
          parentDir: parentDir(node.path),
        }
        dragEndedRef.current = false
        markOwnNativeDrag(local)
        await startFileDrag(local, compactDragImagePng(node.name))
        dragEndedRef.current = true
      } catch (error) {
        const message = toErrorMessage(error)
        toast.error(t("toasts.transferFailed"), {
          // 对方节点比本机旧，不认识下载请求。
          description: message.includes("unknown variant `get_begin`")
            ? t("toasts.pullNeedsUpgrade")
            : message,
        })
      }
    },
    [t, tCommon]
  )

  const onEntryDragStart = useCallback(
    (event: React.DragEvent, node: FileTreeNode) => {
      const rootPath = folder?.path
      if (!rootPath) return
      const device = parseDeviceRef(rootPath)
      if (device && node.kind === "file" && isDesktop()) {
        event.preventDefault()
        setFocusedTreePath(node.path)
        void dragDeviceFileOut(
          device.deviceId,
          joinFsPath(device.value, node.path),
          node
        )
        return
      }
      const absPath = joinFsPath(rootPath, node.path)
      const payload: FileTreeDragPayload = {
        rootPath,
        relPath: node.path,
        absPath,
        name: node.name,
        kind: node.kind,
      }
      dragSourceRef.current = {
        relPath: node.path,
        kind: node.kind,
        parentDir: parentDir(node.path),
      }
      dragEndedRef.current = false
      writeFileTreeDragData(event.dataTransfer, payload)
      // Let the target choose: "move" for a tree folder, "copy" for the composer.
      event.dataTransfer.effectAllowed = "copyMove"
      applyCompactDragImage(event, node.name)
      // Picking a row up selects it (and, being single-select, deselects every
      // other row). The focus sync keys only on the active file / folder, so
      // this survives the whole drag.
      setFocusedTreePath(node.path)
    },
    [dragDeviceFileOut, folder?.path]
  )

  // 桌面端的放置高亮：WebKit 拖动时不发目标侧的 dragover，但源侧的 `drag` 事件带着光标位置，据此命中。
  const onEntryDrag = useCallback((clientX: number, clientY: number) => {
    if (!isDesktop()) return
    // Some `drag` frames report (0,0) before the cursor is tracked — ignore them
    // so a stray frame doesn't flicker the highlight off.
    if (clientX === 0 && clientY === 0) return
    const src = dragSourceRef.current
    if (!src) {
      setDropDir(null)
      return
    }
    const zone = resolveFileTreeDropZone(
      document.elementFromPoint(clientX, clientY)
    )
    setDropDir(
      zone?.kind === "dir" && canMoveEntry(src, zone.destDir)
        ? zone.destDir
        : null
    )
    useWorkspaceLayoutStore
      .getState()
      .setTreeDropOver(treeDropOverAt(clientX, clientY, src.kind))
  }, [])

  const onEntryDragEnd = useCallback(() => {
    // On desktop the HTML5 `drop` never fires — Tauri's webview consumes the OS
    // drop before WebKit dispatches it — so the drag is committed later from the
    // native DRAG_DROP event, which arrives *after* this `dragend` and still
    // needs the source. Keep it and mark the drag ended so a subsequent foreign
    // drag entering the webview evicts the now-stale source (see the DRAG_ENTER
    // listener) rather than letting an unrelated path-less drop replay it. On
    // the web the DOM `drop` handler has already committed synchronously by now,
    // so clearing here just tidies up after a drop or a cancel.
    if (isDesktop()) {
      dragEndedRef.current = true
    } else {
      dragSourceRef.current = null
    }
    // Drop the highlight on any drag end (including cancel). `dragend` fires on
    // desktop even though `drop` doesn't, and precedes the trailing native
    // DRAG_DROP; the pending move still reads the retained dragSourceRef.
    setDropDir(null)
    useWorkspaceLayoutStore.getState().setTreeDropOver(null)
  }, [])

  // 网页端的放置：容器统一接 dragover / drop，按光标下的 `data-tree-drop-dir` 命中。
  const dropDirAt = useCallback((target: EventTarget) => {
    const src = dragSourceRef.current
    if (!src || !(target instanceof Element)) return null
    const zone = resolveFileTreeDropZone(target)
    return zone?.kind === "dir" && canMoveEntry(src, zone.destDir)
      ? zone.destDir
      : null
  }, [])

  // 放到分栏上：终端粘贴路径（对方的文件粘贴对方机器上的路径），否则在这一栏打开。
  const commitPaneDrop = useCallback(
    async (over: TreeDropOver, relPath: string) => {
      const rootPath = folder?.path
      if (!rootPath) return
      const absPath = joinFsPath(rootPath, relPath)
      if (over.action === "paste") {
        const path = parseDeviceRef(absPath)?.value ?? absPath
        if (!(await pastePathsIntoPane(over.pane, [path]))) {
          toast.error(t("toasts.dropPathFailed"))
        }
        return
      }
      if (folderId == null) return
      await openFilePreview(relPath, { folderId })
      const tab = useWorkspaceFileStore
        .getState()
        .fileTabs.find((item) => item.kind === "file" && item.path === absPath)
      if (tab) {
        useWorkspaceLayoutStore
          .getState()
          .dropWorkspaceTab({ kind: "file", id: tab.id }, over.pane, null)
      }
    },
    [folder?.path, folderId, openFilePreview, t]
  )

  // 网页端放到分栏上：树和插件页自己接的 drop 已 preventDefault，这里只管剩下的。
  useEffect(() => {
    if (isDesktop()) return
    const overAt = (event: DragEvent) => {
      const src = dragSourceRef.current
      return src && !event.defaultPrevented
        ? treeDropOverAt(event.clientX, event.clientY, src.kind)
        : null
    }
    const onDragOver = (event: DragEvent) => {
      const over = overAt(event)
      useWorkspaceLayoutStore.getState().setTreeDropOver(over)
      if (!over || !event.dataTransfer) return
      event.preventDefault()
      event.dataTransfer.dropEffect = "copy"
    }
    const onDrop = (event: DragEvent) => {
      const over = overAt(event)
      const src = dragSourceRef.current
      useWorkspaceLayoutStore.getState().setTreeDropOver(null)
      if (!over || !src) return
      event.preventDefault()
      dragSourceRef.current = null
      void commitPaneDrop(over, src.relPath)
    }
    window.addEventListener("dragover", onDragOver)
    window.addEventListener("drop", onDrop)
    return () => {
      window.removeEventListener("dragover", onDragOver)
      window.removeEventListener("drop", onDrop)
      useWorkspaceLayoutStore.getState().setTreeDropOver(null)
    }
  }, [commitPaneDrop])

  const treeDndValue = useMemo<TreeDndHandlers>(
    () => ({ onEntryDragStart, onEntryDrag, onEntryDragEnd }),
    [onEntryDragStart, onEntryDrag, onEntryDragEnd]
  )

  // Desktop commit path. Tauri's webview drag-drop handler always reports the
  // OS drop as handled, so WebKit never dispatches an HTML5 `drop` to the DOM
  // and the tree/composer `onDrop` handlers (which drive the web path) never
  // run. Tauri does emit its own drag-drop event for the same gesture, so we
  // finish an in-flight tree drag here: an internal drag reports no `paths`
  // (only OS file drops carry paths — those belong to the composer's uploader),
  // and we hit-test the drop coordinates against the `data-tree-drop-*` markers
  // to decide between a directory move and a composer insert.
  const commitDesktopDrop = useCallback(
    (droppedPaths: string[], position: { x: number; y: number }) => {
      // 自己发起的系统拖动放回窗口：按树内拖动处理，缓存路径不是用户要传的文件。
      const paths = isOwnNativeDrag(droppedPaths[0]) ? [] : droppedPaths
      const hit = () => resolveFileTreeDropZone(elementAtDropPosition(position))
      // 系统文件拖进打开着的对方项目的目录：传过去。
      const device = folder?.path ? parseDeviceRef(folder.path) : null
      if (paths.length > 0 && device) {
        const zone = hit()
        if (zone?.kind !== "dir") return
        const dir = joinFsPath(device.value, zone.destDir)
        for (const path of paths) {
          transferInto({ deviceId: device.deviceId, dir }, path).catch(
            (error) =>
              toast.error(t("toasts.transferFailed"), {
                description: toErrorMessage(error),
              })
          )
        }
        return
      }
      const src = dragSourceRef.current
      if (!src) return
      // OS file drops carry `paths`; those are the composer uploader's job. An
      // internal tree drag has none — but neither do foreign text/link/other
      // non-file drops, so also require our own retained source (evicted by the
      // DRAG_ENTER listener once a new drag begins) before acting.
      if (paths.length > 0) return
      dragSourceRef.current = null
      dragEndedRef.current = false
      const rootPath = folder?.path
      if (!rootPath) return
      const zone = hit()
      if (!zone) {
        const point = cssDropPoint(position)
        const over = treeDropOverAt(point.x, point.y, src.kind)
        if (over) void commitPaneDrop(over, src.relPath)
        return
      }
      if (zone.kind === "device") {
        // 拖到另一台设备的项目里：传过去（目录暂不支持）。
        if (src.kind === "dir") {
          toast.error(t("toasts.transferDirUnsupported"))
        } else {
          transferInto(zone, joinFsPath(rootPath, src.relPath)).catch((error) =>
            toast.error(t("toasts.transferFailed"), {
              description: toErrorMessage(error),
            })
          )
        }
      } else if (zone.kind === "dir") {
        if (canMoveEntry(src, zone.destDir)) {
          void handleMoveEntry(src.relPath, zone.destDir)
        }
      } else {
        emitAttachFileToSession({
          tabId: zone.tabId,
          path: joinFsPath(rootPath, src.relPath),
        })
      }
    },
    [commitPaneDrop, folder?.path, handleMoveEntry, t]
  )
  // Read at event time so the Tauri listener can subscribe once (below) yet
  // always see the latest folder / move handler.
  const commitDesktopDropRef = useRef(commitDesktopDrop)
  useEffect(() => {
    commitDesktopDropRef.current = commitDesktopDrop
  }, [commitDesktopDrop])

  useEffect(() => {
    if (!isDesktop()) return
    let cancelled = false
    const unlisteners: Array<() => void> = []
    const setup = async () => {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview")
      const { TauriEvent } = await import("@tauri-apps/api/event")
      const webview = getCurrentWebview()
      // Which directory zone (relative path; "" = root) the drag is over, or
      // null. Mirrors commitDesktopDrop's hit-test but for the live highlight:
      // same authoritative-CSS-pixel scaling (macOS window points already equal
      // CSS px; elsewhere physical ÷ DPR), and only a *droppable* directory
      // (canMoveEntry) lights up — hovering a file, the composer, or an invalid
      // target clears it.
      const resolveNativeDropDir = (position: {
        x: number
        y: number
      }): string | null => {
        const zone = resolveFileTreeDropZone(elementAtDropPosition(position))
        if (zone?.kind !== "dir") return null
        // 系统文件拖进对方项目：高亮的目录就是放下后传入的目录。
        if (osDragRef.current)
          return deviceRootRef.current ? zone.destDir : null
        const src = dragSourceRef.current
        return src && canMoveEntry(src, zone.destDir) ? zone.destDir : null
      }
      const unlistenOver = await webview.listen<{
        position: { x: number; y: number }
      }>(TauriEvent.DRAG_OVER, (event) => {
        if (cancelled) return
        setDropDir(resolveNativeDropDir(event.payload.position))
        // 系统文件的放置提示归 useOsFileDropToTerminals。
        if (osDragRef.current) return
        const src = dragSourceRef.current
        const point = cssDropPoint(event.payload.position)
        useWorkspaceLayoutStore
          .getState()
          .setTreeDropOver(
            src ? treeDropOverAt(point.x, point.y, src.kind) : null
          )
      })
      const unlistenLeave = await webview.listen(TauriEvent.DRAG_LEAVE, () => {
        if (cancelled) return
        setDropDir(null)
        useWorkspaceLayoutStore.getState().setTreeDropOver(null)
      })
      const unlistenDrop = await webview.listen<{
        paths: string[]
        position: { x: number; y: number }
      }>(TauriEvent.DRAG_DROP, (event) => {
        if (cancelled) return
        setDropDir(null)
        useWorkspaceLayoutStore.getState().setTreeDropOver(null)
        commitDesktopDropRef.current(
          event.payload.paths,
          event.payload.position
        )
      })
      // A new drag entering the webview after our own drag ended means the
      // retained source belongs to a cancelled drag — evict it so this foreign
      // (also path-less) drop can't replay it. Our own drag re-enters while
      // `dragEndedRef` is false (dragstart runs first), so it's untouched.
      const unlistenEnter = await webview.listen<{
        paths: string[]
      }>(TauriEvent.DRAG_ENTER, (event) => {
        if (cancelled) return
        const first = event.payload.paths[0]
        osDragRef.current = first !== undefined && !isOwnNativeDrag(first)
        if (dragEndedRef.current) {
          dragSourceRef.current = null
          dragEndedRef.current = false
        }
      })
      if (cancelled) {
        unlistenOver()
        unlistenLeave()
        unlistenDrop()
        unlistenEnter()
        return
      }
      unlisteners.push(unlistenOver, unlistenLeave, unlistenDrop, unlistenEnter)
    }
    void setup()
    return () => {
      cancelled = true
      for (const unlisten of unlisteners.splice(0)) unlisten()
    }
  }, [])

  // A workspace-folder switch invalidates any retained drag source: its path is
  // relative to the previous root, so a trailing native drop must not move it
  // under the new root.
  useEffect(() => {
    dragSourceRef.current = null
    dragEndedRef.current = false
    setDropDir(null)
  }, [folder?.path])

  const handleOpenDirInTerminal = useCallback(
    async (dirPath: string, fileName: string) => {
      void fileName
      if (!folder) {
        toast.error(t("toasts.openBuiltinTerminalFailed"))
        return
      }
      await createAndOpenFolderTerminal(
        { cwd: dirPath, folderId: folder.id },
        tTerminal
      )
    },
    [folder, t, tTerminal]
  )

  const handleRequestCreate = useCallback(
    (parentPath: string, kind: "file" | "dir") => {
      setCreateParentPath(parentPath)
      setCreateKind(kind)
      setCreateName("")
    },
    []
  )

  const handleRequestRename = useCallback((target: FileActionTarget) => {
    setRenameTarget(target)
    setRenameValue(target.name)
  }, [])

  const handleRequestDelete = useCallback((target: FileActionTarget) => {
    setDeleteTarget(target)
  }, [])

  const resetDirectoryGitActionDialog = useCallback(() => {
    setDirectoryGitActionType(null)
    setDirectoryGitActionTarget(null)
    setDirectoryGitCandidates([])
    setDirectoryGitSelectedPaths(new Set())
    setDirectoryGitExpandedPaths(new Set([DIRECTORY_GIT_TREE_ROOT_PATH]))
    setDirectoryGitError(null)
    setDirectoryGitLoading(false)
    setDirectoryGitSubmitting(false)
  }, [])

  // Close in-panel dialogs the instant the ACTIVE folder changes (keyed on the
  // live id, not the deferred `folder`) so a dialog opened under the previous
  // folder can't act (rename / create / delete / rollback / compare / batch)
  // against the new one after the deferred render settles and it re-mounts.
  useEffect(() => {
    loadGenRef.current++
    setRenameTarget(null)
    setCreateParentPath(null)
    setDeleteTarget(null)
    setRollbackTarget(null)
    setCompareTarget(null)
    // Also drop the loaded branch list so a compare dialog reopened under the
    // new folder starts empty (loading) rather than briefly showing — and
    // letting the user act on — the previous folder's branches.
    setCompareBranchList({ local: [], remote: [], worktree_branches: [] })
    setCompareCurrentBranch(null)
    setCompareBranchLoading(false)
    resetDirectoryGitActionDialog()
  }, [activeFolder?.id, resetDirectoryGitActionDialog])

  const openDirectoryGitActionDialog = useCallback(
    async (action: DirectoryGitAction, target: FileActionTarget) => {
      if (!folder?.path) return
      const gen = loadGenRef.current
      setDirectoryGitActionType(action)
      setDirectoryGitActionTarget(target)
      setDirectoryGitCandidates([])
      setDirectoryGitSelectedPaths(new Set())
      setDirectoryGitExpandedPaths(new Set([DIRECTORY_GIT_TREE_ROOT_PATH]))
      setDirectoryGitError(null)
      setDirectoryGitLoading(true)

      try {
        const statusEntries = await loadCachedGitStatus(folder.path)
        // Bail if the folder switched while this request was in flight — writing
        // now would clobber (or, on an empty result, close) a dialog reopened
        // under the new folder.
        if (gen !== loadGenRef.current) return
        const scopedEntries = scopeGitStatusEntriesForDirectory(
          statusEntries,
          target.path
        )
        const candidates = filterDirectoryGitCandidates(scopedEntries, action)
        if (candidates.length === 0) {
          resetDirectoryGitActionDialog()
          toast.info(
            action === "add"
              ? t("toasts.noAddableFilesInDir")
              : t("toasts.noRollbackFilesInDir")
          )
          return
        }

        const treeNodes = buildDirectoryGitTree(candidates, target.path)
        const expanded = collectDirectoryGitTreeExpandedPaths(treeNodes)
        expanded.add(DIRECTORY_GIT_TREE_ROOT_PATH)

        setDirectoryGitCandidates(candidates)
        setDirectoryGitSelectedPaths(
          new Set(candidates.map((entry) => entry.path))
        )
        setDirectoryGitExpandedPaths(expanded)
      } catch (error) {
        // Same generation guard on the error path: a stale folder-A rejection
        // must not write its error into (nor toggle the loading of) a dialog
        // reopened under folder B.
        if (gen !== loadGenRef.current) return
        const message = toErrorMessage(error)
        setDirectoryGitError(message)
      } finally {
        if (gen === loadGenRef.current) setDirectoryGitLoading(false)
      }
    },
    [folder?.path, resetDirectoryGitActionDialog, t]
  )

  const handleRequestRollback = useCallback(
    (target: FileActionTarget) => {
      if (target.kind === "dir") {
        void openDirectoryGitActionDialog("rollback", target)
        return
      }
      setRollbackTarget(target)
    },
    [openDirectoryGitActionDialog]
  )

  const handleAddToVcs = useCallback(
    async (target: FileActionTarget) => {
      if (target.kind === "dir") {
        await openDirectoryGitActionDialog("add", target)
        return
      }
      if (!folder?.path) return
      try {
        await gitAddFiles(folder.path, [target.path])
        invalidateGitFolderCache(folder.path)
        toast.success(t("toasts.addedToVcs", { name: target.name }))
        await fetchTree()
      } catch (error) {
        const message = toErrorMessage(error)
        toast.error(t("toasts.addToVcsFailed"), { description: message })
      }
    },
    [fetchTree, folder?.path, openDirectoryGitActionDialog, t]
  )

  const loadCompareBranches = useCallback(async () => {
    if (!folder?.path) {
      setCompareBranchList({ local: [], remote: [], worktree_branches: [] })
      setCompareCurrentBranch(null)
      return
    }
    const gen = loadGenRef.current
    setCompareBranchLoading(true)
    try {
      const [branchesResult, currentBranchResult] = await Promise.allSettled([
        gitListAllBranches(folder.path),
        getGitBranch(folder.path),
      ])
      // Bail if the folder switched mid-flight — writing folder-A branches into a
      // compare dialog reopened under folder B would let the user diff against the
      // wrong repo's branch.
      if (gen !== loadGenRef.current) return

      if (branchesResult.status === "fulfilled") {
        setCompareBranchList(branchesResult.value)
      } else {
        setCompareBranchList({ local: [], remote: [], worktree_branches: [] })
        const message =
          branchesResult.reason instanceof Error
            ? branchesResult.reason.message
            : String(branchesResult.reason)
        toast.error(t("toasts.loadBranchesFailed"), { description: message })
      }

      if (currentBranchResult.status === "fulfilled") {
        setCompareCurrentBranch(currentBranchResult.value)
      } else {
        setCompareCurrentBranch(null)
      }
    } catch (error) {
      // Same generation guard on the error path: a stale folder-A failure must
      // not clobber (nor toggle the loading of) a compare dialog reopened under
      // folder B.
      if (gen !== loadGenRef.current) return
      setCompareBranchList({ local: [], remote: [], worktree_branches: [] })
      setCompareCurrentBranch(null)
      const message = toErrorMessage(error)
      toast.error(t("toasts.loadBranchesFailed"), { description: message })
    } finally {
      if (gen === loadGenRef.current) setCompareBranchLoading(false)
    }
  }, [folder?.path, t])

  const handleRequestCompareWithBranch = useCallback(
    (target: FileActionTarget) => {
      setCompareTarget(target)
      setCompareBranchFilter("")
      setCompareRecentOpen(true)
      setCompareLocalOpen(false)
      setCompareRemoteOpen(false)
      void loadCompareBranches()
    },
    [loadCompareBranches]
  )

  const compareFilterKeyword = useMemo(
    () => compareBranchFilter.trim().toLowerCase(),
    [compareBranchFilter]
  )

  const filteredCompareRecentBranches = useMemo(() => {
    if (!compareCurrentBranch) return []
    if (!compareFilterKeyword) return [compareCurrentBranch]
    return compareCurrentBranch.toLowerCase().includes(compareFilterKeyword)
      ? [compareCurrentBranch]
      : []
  }, [compareCurrentBranch, compareFilterKeyword])

  const filteredCompareBranches = useMemo(() => {
    if (!compareFilterKeyword) {
      return compareBranchList
    }

    return {
      local: compareBranchList.local.filter((branch) =>
        branch.toLowerCase().includes(compareFilterKeyword)
      ),
      remote: compareBranchList.remote.filter((branch) =>
        branch.toLowerCase().includes(compareFilterKeyword)
      ),
    }
  }, [compareBranchList, compareFilterKeyword])

  const groupedCompareRemoteBranches = useMemo(() => {
    const groups: Record<string, string[]> = {}
    for (const b of filteredCompareBranches.remote) {
      const slashIndex = b.indexOf("/")
      const remoteName = slashIndex > 0 ? b.substring(0, slashIndex) : "origin"
      if (!groups[remoteName]) groups[remoteName] = []
      groups[remoteName].push(b)
    }
    return groups
  }, [filteredCompareBranches.remote])
  const compareRemoteNames = Object.keys(groupedCompareRemoteBranches)
  const hasMultipleCompareRemotes = compareRemoteNames.length > 1

  const directoryGitTreeNodes = useMemo(() => {
    if (!directoryGitActionTarget) return []
    return buildDirectoryGitTree(
      directoryGitCandidates,
      directoryGitActionTarget.path
    )
  }, [directoryGitActionTarget, directoryGitCandidates])

  const directoryGitAllFilePaths = useMemo(
    () => directoryGitCandidates.map((entry) => entry.path),
    [directoryGitCandidates]
  )

  const directoryGitAllSelected = useMemo(
    () =>
      directoryGitAllFilePaths.length > 0 &&
      directoryGitAllFilePaths.every((path) =>
        directoryGitSelectedPaths.has(path)
      ),
    [directoryGitAllFilePaths, directoryGitSelectedPaths]
  )

  const directoryGitFilePathSet = useMemo(
    () => new Set(directoryGitAllFilePaths),
    [directoryGitAllFilePaths]
  )

  const directoryGitLeafPathsByDirPath = useMemo(() => {
    const next = new Map<string, string[]>()
    const collect = (node: DirectoryGitTreeNode) => {
      if (node.kind === "file") return
      next.set(node.path, collectDirectoryGitTreeLeafPaths(node))
      for (const child of node.children) {
        if (child.kind === "dir") collect(child)
      }
    }
    for (const node of directoryGitTreeNodes) {
      if (node.kind === "dir") collect(node)
    }
    return next
  }, [directoryGitTreeNodes])

  const handleToggleDirectoryGitFile = useCallback((path: string) => {
    setDirectoryGitSelectedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) {
        next.delete(path)
      } else {
        next.add(path)
      }
      return next
    })
  }, [])

  const handleToggleDirectoryGitSelectAll = useCallback(() => {
    setDirectoryGitSelectedPaths((prev) => {
      if (
        directoryGitAllFilePaths.length > 0 &&
        directoryGitAllFilePaths.every((path) => prev.has(path))
      ) {
        return new Set<string>()
      }
      return new Set(directoryGitAllFilePaths)
    })
  }, [directoryGitAllFilePaths])

  const handleToggleDirectoryGitDir = useCallback(
    (dirPath: string) => {
      const leafPaths = directoryGitLeafPathsByDirPath.get(dirPath) ?? []
      if (leafPaths.length === 0) return
      setDirectoryGitSelectedPaths((prev) => {
        const next = new Set(prev)
        const allSelected = leafPaths.every((path) => next.has(path))
        if (allSelected) {
          for (const path of leafPaths) next.delete(path)
        } else {
          for (const path of leafPaths) next.add(path)
        }
        return next
      })
    },
    [directoryGitLeafPathsByDirPath]
  )

  const handleDirectoryGitTreeSelect = useCallback(
    (path: string) => {
      if (path === DIRECTORY_GIT_TREE_ROOT_PATH) {
        handleToggleDirectoryGitSelectAll()
        return
      }

      if (directoryGitLeafPathsByDirPath.has(path)) {
        handleToggleDirectoryGitDir(path)
        return
      }

      if (directoryGitFilePathSet.has(path)) {
        handleToggleDirectoryGitFile(path)
      }
    },
    [
      directoryGitFilePathSet,
      directoryGitLeafPathsByDirPath,
      handleToggleDirectoryGitDir,
      handleToggleDirectoryGitFile,
      handleToggleDirectoryGitSelectAll,
    ]
  )

  const renderDirectoryGitTreeNode = useCallback(
    (node: DirectoryGitTreeNode): ReactNode => {
      if (node.kind === "dir") {
        const leafPaths = directoryGitLeafPathsByDirPath.get(node.path) ?? []
        const allSelected =
          leafPaths.length > 0 &&
          leafPaths.every((path) => directoryGitSelectedPaths.has(path))
        const partiallySelected =
          !allSelected &&
          leafPaths.some((path) => directoryGitSelectedPaths.has(path))
        return (
          <FileTreeFolder
            key={node.path}
            path={node.path}
            name={`${allSelected ? "[x]" : partiallySelected ? "[-]" : "[ ]"} ${node.name}`}
            suffix={`(${node.fileCount})`}
            suffixClassName="text-muted-foreground/45"
            title={node.path}
          >
            {node.children.map(renderDirectoryGitTreeNode)}
          </FileTreeFolder>
        )
      }

      const selected = directoryGitSelectedPaths.has(node.path)
      return (
        <FileTreeFile
          key={node.path}
          path={node.path}
          name={node.name}
          className="gap-1 px-1.5 py-1"
          title={node.path}
        >
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              handleToggleDirectoryGitFile(node.path)
            }}
            className={
              selected
                ? "flex h-4 w-4 shrink-0 items-center justify-center rounded border border-primary bg-primary text-primary-foreground transition-colors"
                : "flex h-4 w-4 shrink-0 items-center justify-center rounded border border-input transition-colors"
            }
            aria-label={t("aria.selectPath", {
              action: selected ? t("actions.unselect") : t("actions.select"),
              path: node.path,
            })}
            disabled={directoryGitSubmitting}
          >
            {selected && <Check className="h-3 w-3" />}
          </button>
          <button
            type="button"
            className="flex-1 truncate text-left"
            onClick={(event) => {
              event.stopPropagation()
              handleToggleDirectoryGitFile(node.path)
            }}
            title={node.path}
            disabled={directoryGitSubmitting}
          >
            {node.name}
          </button>
          <span className="w-8 shrink-0 text-right text-[10px] font-medium text-muted-foreground">
            {node.status}
          </span>
        </FileTreeFile>
      )
    },
    [
      directoryGitLeafPathsByDirPath,
      directoryGitSelectedPaths,
      directoryGitSubmitting,
      handleToggleDirectoryGitFile,
      t,
    ]
  )

  const handleCreateConfirm = useCallback(async () => {
    if (!folder?.path || createParentPath === null) return
    const trimmedName = createName.trim()
    if (!trimmedName) {
      setCreateParentPath(null)
      return
    }

    setCreating(true)
    try {
      await createFileTreeEntry(
        folder.path,
        createParentPath,
        trimmedName,
        createKind
      )
      setCreateParentPath(null)
      setCreateName("")
      await fetchTree()
    } catch (error) {
      const message = toErrorMessage(error)
      toast.error(t("toasts.createFailed"), { description: message })
    } finally {
      setCreating(false)
    }
  }, [createKind, createName, createParentPath, fetchTree, folder?.path, t])

  const handleRenameConfirm = useCallback(async () => {
    if (!folder?.path || !renameTarget) return
    const nextName = renameValue.trim()
    if (!nextName || nextName === renameTarget.name) {
      setRenameTarget(null)
      return
    }

    setRenaming(true)
    try {
      await renameFileTreeEntry(folder.path, renameTarget.path, nextName)
      const oldAbs = joinFsPath(folder.path, renameTarget.path)
      const tabsToClose = useWorkspaceFileStore
        .getState()
        .fileTabs.filter(
          (tab) =>
            tab.kind === "file" &&
            tab.path &&
            (renameTarget.kind === "dir"
              ? tab.path === oldAbs || tab.path.startsWith(`${oldAbs}/`)
              : tab.path === oldAbs)
        )
      for (const tab of tabsToClose) {
        void closeFileTab(tab.id)
      }
      setRenameTarget(null)
      setRenameValue("")
      await fetchTree()
    } catch (error) {
      const message = toErrorMessage(error)
      toast.error(t("toasts.renameFailed"), { description: message })
    } finally {
      setRenaming(false)
    }
  }, [closeFileTab, fetchTree, folder?.path, renameTarget, renameValue, t])

  const handleDeleteConfirm = useCallback(async () => {
    if (!folder?.path || !deleteTarget) return
    setDeleting(true)
    try {
      await deleteFileTreeEntry(folder.path, deleteTarget.path)
      const targetAbs = joinFsPath(folder.path, deleteTarget.path)
      const tabsToClose = useWorkspaceFileStore
        .getState()
        .fileTabs.filter(
          (tab) =>
            tab.kind === "file" &&
            tab.path &&
            (deleteTarget.kind === "dir"
              ? tab.path === targetAbs || tab.path.startsWith(`${targetAbs}/`)
              : tab.path === targetAbs)
        )
      for (const tab of tabsToClose) {
        void closeFileTab(tab.id)
      }
      setDeleteTarget(null)
      await fetchTree()
    } catch (error) {
      const message = toErrorMessage(error)
      toast.error(t("toasts.deleteFailed"), { description: message })
    } finally {
      setDeleting(false)
    }
  }, [closeFileTab, deleteTarget, fetchTree, folder?.path, t])

  const handleRollbackConfirm = useCallback(async () => {
    if (!folder?.path || !rollbackTarget) return
    setRollingBack(true)
    try {
      await gitRollbackFile(folder.path, rollbackTarget.path)
      invalidateGitFolderCache(folder.path)
      toast.success(t("toasts.rolledBack", { name: rollbackTarget.name }))
      setRollbackTarget(null)
      await fetchTree()
    } catch (error) {
      const message = toErrorMessage(error)
      toast.error(t("toasts.rollbackFailed"), { description: message })
    } finally {
      setRollingBack(false)
    }
  }, [fetchTree, folder?.path, rollbackTarget, t])

  const handleDirectoryGitActionConfirm = useCallback(async () => {
    if (!folder?.path || !directoryGitActionType) return
    if (directoryGitSelectedPaths.size === 0) return

    const selectedPaths = Array.from(directoryGitSelectedPaths)
    setDirectoryGitSubmitting(true)
    setDirectoryGitError(null)

    try {
      if (directoryGitActionType === "add") {
        await gitAddFiles(folder.path, selectedPaths)
        invalidateGitFolderCache(folder.path)
        toast.success(
          t("toasts.addedFilesToVcs", {
            count: selectedPaths.length,
          })
        )
      } else {
        for (const filePath of selectedPaths) {
          await gitRollbackFile(folder.path, filePath)
        }
        invalidateGitFolderCache(folder.path)
        toast.success(
          t("toasts.rolledBackFiles", {
            count: selectedPaths.length,
          })
        )
      }

      resetDirectoryGitActionDialog()
      await fetchTree()
    } catch (error) {
      const message = toErrorMessage(error)
      setDirectoryGitError(message)
      toast.error(
        directoryGitActionType === "add"
          ? t("toasts.addToVcsFailed")
          : t("toasts.rollbackFailed"),
        {
          description: message,
        }
      )
    } finally {
      setDirectoryGitSubmitting(false)
    }
  }, [
    directoryGitActionType,
    directoryGitSelectedPaths,
    fetchTree,
    folder?.path,
    resetDirectoryGitActionDialog,
    t,
  ])

  const handleCompareBranchClick = useCallback(
    async (branch: string) => {
      const nextBranch = branch.trim()
      if (!compareTarget || !nextBranch || comparing) return
      setComparing(true)
      try {
        if (compareTarget.kind === "dir") {
          await openBranchDiff(nextBranch, compareTarget.path, {
            mode: "overview",
          })
        } else {
          await openBranchDiff(nextBranch, compareTarget.path)
        }
        setCompareTarget(null)
        setCompareBranchFilter("")
        setCompareCurrentBranch(null)
      } finally {
        setComparing(false)
      }
    },
    [compareTarget, comparing, openBranchDiff]
  )

  const rootNodeName = useMemo(() => {
    if (!folder?.path) return t("workspace")
    return baseName(folder.path)
  }, [folder?.path, t])

  const rootTarget: FileActionTarget = useMemo(
    () => ({ kind: "dir", path: "", name: rootNodeName }),
    [rootNodeName]
  )

  // 顶栏「新建」的落点：选中的文件夹，或选中文件所在的目录；没选中就是项目根。
  const focusedRow = visibleTreeRows.find((row) => row.path === focusedTreePath)
  const createParentDir = !focusedRow
    ? ""
    : focusedRow.kind === "dir"
      ? focusedRow.path
      : parentDir(focusedRow.path)

  const fileSearchBar =
    folder && !hideSearch ? (
      <div className="shrink-0 border-b border-border/50 px-1.5 py-1.5">
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            autoFocus
            value={fileSearchQuery}
            onChange={(event) => setFileSearchQuery(event.target.value)}
            placeholder={tSearch("filePlaceholder")}
            aria-label={tSearch("tabFiles")}
            className="h-8 rounded-full bg-muted/30 pl-8 pr-8 text-sm"
          />
          {fileSearchQuery.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setFileSearchQuery("")
                resetFileSearch()
              }}
              title={tSearch("clearSearch")}
              aria-label={tSearch("clearSearch")}
              className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    ) : null

  const fileSearchResults = fileSearchActive ? (
    <ScrollArea className="min-h-0 flex-1 px-1.5" x="hidden">
      <div className="space-y-0.5 pb-2">
        {fileSearchLoading ? (
          <div className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground">
            <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
            {tSearch("searching")}
          </div>
        ) : filteredFileSearchResults.length === 0 ? (
          <div className="px-2 py-3 text-xs text-muted-foreground">
            {tSearch("noResults")}
          </div>
        ) : (
          filteredFileSearchResults.map((entry) => (
            <button
              key={entry.relativePath}
              type="button"
              data-file-search-result={entry.relativePath}
              onClick={() => handleFileSearchSelect(entry)}
              className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              {entry.kind === "dir" ? (
                <Folder className="h-3.5 w-3.5 shrink-0 text-chart-3" />
              ) : (
                <File className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate text-sm">
                {entry.name}
              </span>
              <span className="max-w-[55%] shrink-0 truncate text-[0.6875rem] text-muted-foreground">
                {entry.relativePath}
              </span>
            </button>
          ))
        )}
      </div>
    </ScrollArea>
  ) : null

  if (!folder) {
    return <AuxPanelNoFolderEmpty />
  }

  // `folderStale` forces the skeleton over the previous folder's tree while the
  // deferred render catches up to the switch (its nodes are still loaded, so the
  // `nodes.length === 0` guard alone wouldn't — see the declaration above).
  if (folderStale || (loading && nodes.length === 0)) {
    return (
      <div className="flex h-full flex-col">
        {fileSearchBar}
        <div className="space-y-2 p-3">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2 ml-4" />
          <Skeleton className="h-4 w-2/3 ml-4" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-3/4 ml-4" />
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex h-full flex-col">
        {fileSearchBar}
        <div className="p-3 text-xs text-destructive">
          <p>{error}</p>
          <Button
            variant="ghost"
            size="xs"
            className="mt-2"
            onClick={() => {
              void fetchTree()
            }}
          >
            {t("retry")}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {workspaceState.degraded && (
        <WorkspaceDegradedBanner onRetry={workspaceState.restart} />
      )}
      <SidebarHeaderActions>
        <SidebarHeaderButton
          icon={FilePlus}
          label={t("createDialog.newFile")}
          onClick={() => handleRequestCreate(createParentDir, "file")}
        />
        <SidebarHeaderButton
          icon={FolderPlus}
          label={t("createDialog.newDirectory")}
          onClick={() => handleRequestCreate(createParentDir, "dir")}
        />
      </SidebarHeaderActions>
      {fileSearchBar}
      {fileSearchActive && fileSearchResults}
      {!fileSearchActive && folder.path && (
        <ExpandedDirectoryWatchers
          rootPath={folder.path}
          expandedPaths={expandedPaths}
          materializedTree={workspaceState.tree}
          onChange={handleExpandedDirectoryChange}
        />
      )}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <ScrollArea
            className={cn(
              "h-full min-h-0 flex-1 overflow-hidden pb-1",
              fileSearchActive && "hidden"
            )}
            x="scroll"
            y="scroll"
          >
            <FileTree
              key={folder?.path ?? "file-tree-empty"}
              ref={treeContainerRef}
              keyboardNavigation
              onKeyDown={handleTreeKeyDown}
              className={cn(
                "border-0 rounded-none bg-transparent w-max min-w-full min-h-full px-1.5 focus:outline-none focus-visible:outline-none",
                // 放到空白处 = 放进项目根目录：整棵树着色。
                dropDir === "" && "bg-muted-foreground/10"
              )}
              expanded={expandedPaths}
              onExpandedChange={setExpandedPaths}
              selectedPath={focusedTreePath}
              onSelect={handleTreeSelect}
              data-tree-drop-dir=""
              onDragOver={(event) => {
                const dest = dropDirAt(event.target)
                setDropDir(dest)
                if (dest === null) return
                event.preventDefault()
                event.dataTransfer.dropEffect = "move"
              }}
              onDragLeave={(event) => {
                const related = event.relatedTarget
                if (
                  related instanceof Node &&
                  event.currentTarget.contains(related)
                )
                  return
                setDropDir(null)
              }}
              onDrop={(event) => {
                const dest = dropDirAt(event.target)
                setDropDir(null)
                const src = dragSourceRef.current
                if (dest === null || !src) return
                event.preventDefault()
                event.stopPropagation()
                dragSourceRef.current = null
                void handleMoveEntry(src.relPath, dest)
              }}
            >
              {folder?.path && (
                <DropDirContext.Provider value={dropDir}>
                  {nodes.map((node) => (
                    <RenderNode
                      key={node.path}
                      node={node}
                      guides={[]}
                      expandedPaths={expandedPaths}
                      workspacePath={folder.path}
                      dnd={treeDndValue}
                      gitEnabled={gitEnabled}
                      gitStatusByPath={gitStatusByPath}
                      gitChangedDirPaths={gitChangedDirPaths}
                      untrackedDirPaths={untrackedDirPaths}
                      directoryGitDecorations={directoryGitDecorations}
                      gitSubmodulePaths={gitSubmodulePaths}
                      ancestorGitignoreIgnored={false}
                      ancestorUntracked={false}
                      onOpenFileDiff={(path) => {
                        if (folderId == null) return
                        void openWorkingTreeDiff(path, { folderId })
                      }}
                      onOpenDirDiff={(path) => {
                        if (folderId == null) return
                        void openWorkingTreeDiff(path, {
                          mode: "overview",
                          folderId,
                        })
                      }}
                      onRequestCompareWithBranch={
                        handleRequestCompareWithBranch
                      }
                      onRequestRollback={handleRequestRollback}
                      onOpenDirInTerminal={handleOpenDirInTerminal}
                      onRequestCreate={handleRequestCreate}
                      onRequestAddToVcs={handleAddToVcs}
                      onRequestRename={handleRequestRename}
                      onRequestDelete={handleRequestDelete}
                      onCopyEntry={handleCopyEntry}
                      onPasteInto={handlePasteInto}
                    />
                  ))}
                </DropDirContext.Provider>
              )}
            </FileTree>
          </ScrollArea>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <PasteMenuItem onPaste={() => handlePasteInto("")} />
          <ContextMenuSub>
            <ContextMenuSubTrigger disabled={!gitEnabled}>
              {t("git")}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem
                onSelect={() => void handleAddToVcs(rootTarget)}
                disabled={!gitEnabled}
              >
                {t("actions.addToVcs")}
              </ContextMenuItem>
              <ContextMenuItem
                onSelect={() =>
                  void openWorkingTreeDiff(".", {
                    mode: "overview",
                  })
                }
                disabled={!gitEnabled}
              >
                {tCommon("viewDiff")}
              </ContextMenuItem>
              <ContextMenuItem
                onSelect={() => handleRequestCompareWithBranch(rootTarget)}
                disabled={!gitEnabled}
              >
                {t("compareWithBranch")}
              </ContextMenuItem>
              <ContextMenuItem
                variant="destructive"
                onSelect={() => handleRequestRollback(rootTarget)}
                disabled={!gitEnabled}
              >
                {t("actions.rollback")}
              </ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </ContextMenuContent>
      </ContextMenu>

      <Dialog
        open={createParentPath !== null}
        onOpenChange={(open) => {
          if (open) return
          setCreateParentPath(null)
          setCreateName("")
        }}
      >
        <DialogContent
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            const input = (
              e.currentTarget as HTMLElement | null
            )?.querySelector("input")
            if (input) requestAnimationFrame(() => input.focus())
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {createKind === "dir"
                ? t("createDialog.newDirectory")
                : t("createDialog.newFile")}
            </DialogTitle>
            <DialogDescription>
              {t("createDialog.description", {
                kind:
                  createKind === "dir"
                    ? t("newDirectory").toLowerCase()
                    : t("newFile").toLowerCase(),
              })}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void handleCreateConfirm()
            }}
            className="space-y-4"
          >
            <Input
              value={createName}
              onChange={(event) => setCreateName(event.target.value)}
              disabled={creating}
              placeholder={
                createKind === "dir"
                  ? t("createDialog.placeholderDirectory")
                  : t("createDialog.placeholderFile")
              }
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={creating}
                onClick={() => {
                  setCreateParentPath(null)
                  setCreateName("")
                }}
              >
                {tCommon("cancel")}
              </Button>
              <Button type="submit" disabled={creating || !createName.trim()}>
                {tCommon("create")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(open) => {
          if (open) return
          setRenameTarget(null)
          setRenameValue("")
        }}
      >
        <DialogContent
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            const input = (
              e.currentTarget as HTMLElement | null
            )?.querySelector("input")
            if (input) requestAnimationFrame(() => input.focus())
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {renameTarget?.kind === "dir"
                ? t("renameDialog.renameDirectory")
                : t("renameDialog.renameFile")}
            </DialogTitle>
            <DialogDescription>
              {t("renameDialog.description")}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void handleRenameConfirm()
            }}
            className="space-y-4"
          >
            <Input
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              disabled={renaming}
              placeholder={
                renameTarget?.kind === "dir"
                  ? t("renameDialog.placeholderDirectory")
                  : t("renameDialog.placeholderFile")
              }
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={renaming}
                onClick={() => {
                  setRenameTarget(null)
                  setRenameValue("")
                }}
              >
                {tCommon("cancel")}
              </Button>
              <Button type="submit" disabled={renaming}>
                {tCommon("confirm")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(directoryGitActionType && directoryGitActionTarget)}
        onOpenChange={(open) => {
          if (open) return
          resetDirectoryGitActionDialog()
        }}
      >
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {directoryGitActionType === "add"
                ? t("actions.addToVcs")
                : t("actions.rollback")}
            </DialogTitle>
            <DialogDescription>
              {directoryGitActionTarget
                ? directoryGitActionType === "add"
                  ? t("directoryDialog.descriptionAdd", {
                      path: directoryGitActionTarget.path,
                    })
                  : t("directoryDialog.descriptionRollback", {
                      path: directoryGitActionTarget.path,
                    })
                : t("directoryDialog.descriptionFallback")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                {t("directoryDialog.selectionCount", {
                  selected: directoryGitSelectedPaths.size,
                  total: directoryGitAllFilePaths.length,
                })}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={directoryGitLoading || directoryGitSubmitting}
                onClick={handleToggleDirectoryGitSelectAll}
              >
                {directoryGitAllSelected
                  ? t("directoryDialog.unselectAll")
                  : t("directoryDialog.selectAll")}
              </Button>
            </div>
            <div className="max-h-80 overflow-auto rounded-md border">
              {directoryGitLoading ? (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  {t("directoryDialog.loadingCandidates")}
                </div>
              ) : directoryGitError ? (
                <div className="p-3 text-xs text-destructive">
                  {directoryGitError}
                </div>
              ) : directoryGitTreeNodes.length > 0 &&
                directoryGitActionTarget ? (
                <FileTree
                  className="text-xs [&>div]:p-1"
                  expanded={directoryGitExpandedPaths}
                  onSelect={handleDirectoryGitTreeSelect}
                  onExpandedChange={setDirectoryGitExpandedPaths}
                >
                  <FileTreeFolder
                    path={DIRECTORY_GIT_TREE_ROOT_PATH}
                    name={directoryGitActionTarget.name}
                    suffix={`(${directoryGitAllFilePaths.length})`}
                    suffixClassName="text-muted-foreground/45"
                    title={directoryGitActionTarget.path}
                  >
                    {directoryGitTreeNodes.map(renderDirectoryGitTreeNode)}
                  </FileTreeFolder>
                </FileTree>
              ) : (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  {t("directoryDialog.noOperableFiles")}
                </div>
              )}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={directoryGitSubmitting}
                onClick={resetDirectoryGitActionDialog}
              >
                {tCommon("cancel")}
              </Button>
              <Button
                type="button"
                variant={
                  directoryGitActionType === "rollback"
                    ? "destructive"
                    : "default"
                }
                disabled={
                  directoryGitLoading ||
                  directoryGitSubmitting ||
                  directoryGitSelectedPaths.size === 0
                }
                onClick={() => {
                  void handleDirectoryGitActionConfirm()
                }}
              >
                {directoryGitActionType === "add"
                  ? t("actions.addToVcs")
                  : t("actions.rollback")}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(compareTarget)}
        onOpenChange={(open) => {
          if (open) return
          setCompareTarget(null)
          setCompareBranchFilter("")
          setCompareCurrentBranch(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("compareDialog.title")}</DialogTitle>
            <DialogDescription>
              {compareTarget
                ? t("compareDialog.descriptionWithTarget", {
                    kind:
                      compareTarget.kind === "dir"
                        ? t("compareDialog.kindDirectory")
                        : t("compareDialog.kindFile"),
                    path: compareTarget.path,
                  })
                : t("compareDialog.descriptionFallback")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <Input
              value={compareBranchFilter}
              onChange={(event) => setCompareBranchFilter(event.target.value)}
              placeholder={t("compareDialog.filterPlaceholder")}
              autoFocus
              disabled={comparing}
            />
            <div className="text-xs text-muted-foreground">
              {t("compareDialog.singleClickHint")}
            </div>
            <div className="space-y-2">
              <div className="max-h-56 overflow-y-auto rounded-xl border p-2 space-y-3">
                {compareBranchLoading ? (
                  <div className="py-6 text-center text-xs text-muted-foreground">
                    {t("compareDialog.loadingBranches")}
                  </div>
                ) : (
                  <>
                    <Collapsible
                      open={compareRecentOpen}
                      onOpenChange={setCompareRecentOpen}
                    >
                      <CollapsibleTrigger className="flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground select-none outline-hidden">
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform [[data-state=open]>&]:rotate-90" />
                        {t("compareDialog.recentBranches", {
                          count: filteredCompareRecentBranches.length,
                        })}
                      </CollapsibleTrigger>
                      <CollapsibleContent className="space-y-1 pt-1">
                        {filteredCompareRecentBranches.length > 0 ? (
                          filteredCompareRecentBranches.map((branch) => (
                            <Button
                              key={`recent-${branch}`}
                              type="button"
                              size="xs"
                              variant="ghost"
                              className="w-full justify-start"
                              onClick={() => {
                                void handleCompareBranchClick(branch)
                              }}
                              disabled={comparing}
                            >
                              {branch}
                            </Button>
                          ))
                        ) : (
                          <div className="px-2 text-xs text-muted-foreground">
                            {t("compareDialog.noCurrentBranch")}
                          </div>
                        )}
                      </CollapsibleContent>
                    </Collapsible>
                    <Collapsible
                      open={compareLocalOpen}
                      onOpenChange={setCompareLocalOpen}
                    >
                      <CollapsibleTrigger className="flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground select-none outline-hidden">
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform [[data-state=open]>&]:rotate-90" />
                        {t("compareDialog.localBranches", {
                          count: filteredCompareBranches.local.length,
                        })}
                      </CollapsibleTrigger>
                      <CollapsibleContent className="space-y-1 pt-1">
                        {filteredCompareBranches.local.length > 0 ? (
                          filteredCompareBranches.local.map((branch) => (
                            <Button
                              key={`local-${branch}`}
                              type="button"
                              size="xs"
                              variant="ghost"
                              className="w-full justify-start"
                              onClick={() => {
                                void handleCompareBranchClick(branch)
                              }}
                              disabled={comparing}
                            >
                              {branch}
                            </Button>
                          ))
                        ) : (
                          <div className="px-2 text-xs text-muted-foreground">
                            {t("compareDialog.noMatchingBranches")}
                          </div>
                        )}
                      </CollapsibleContent>
                    </Collapsible>
                    <Collapsible
                      open={compareRemoteOpen}
                      onOpenChange={setCompareRemoteOpen}
                    >
                      <CollapsibleTrigger className="flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground select-none outline-hidden">
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform [[data-state=open]>&]:rotate-90" />
                        {t("compareDialog.remoteBranches", {
                          count: filteredCompareBranches.remote.length,
                        })}
                      </CollapsibleTrigger>
                      <CollapsibleContent className="space-y-1 pt-1">
                        {filteredCompareBranches.remote.length > 0 ? (
                          hasMultipleCompareRemotes ? (
                            compareRemoteNames.map((remoteName) => (
                              <Collapsible key={remoteName}>
                                <CollapsibleTrigger className="flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 pl-5 text-sm hover:bg-accent hover:text-accent-foreground select-none outline-hidden">
                                  <ChevronRight className="h-3 w-3 shrink-0 transition-transform [[data-state=open]>&]:rotate-90" />
                                  {remoteName} (
                                  {
                                    groupedCompareRemoteBranches[remoteName]
                                      .length
                                  }
                                  )
                                </CollapsibleTrigger>
                                <CollapsibleContent className="space-y-1 pt-1 pl-3">
                                  {groupedCompareRemoteBranches[remoteName].map(
                                    (branch) => (
                                      <Button
                                        key={`remote-${branch}`}
                                        type="button"
                                        size="xs"
                                        variant="ghost"
                                        className="w-full justify-start"
                                        onClick={() => {
                                          void handleCompareBranchClick(branch)
                                        }}
                                        disabled={comparing}
                                      >
                                        {branch.substring(
                                          remoteName.length + 1
                                        )}
                                      </Button>
                                    )
                                  )}
                                </CollapsibleContent>
                              </Collapsible>
                            ))
                          ) : (
                            filteredCompareBranches.remote.map((branch) => {
                              const slashIndex = branch.indexOf("/")
                              const shortName =
                                slashIndex > 0
                                  ? branch.substring(slashIndex + 1)
                                  : branch
                              return (
                                <Button
                                  key={`remote-${branch}`}
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  className="w-full justify-start pl-4"
                                  onClick={() => {
                                    void handleCompareBranchClick(branch)
                                  }}
                                  disabled={comparing}
                                >
                                  {shortName}
                                </Button>
                              )
                            })
                          )
                        ) : (
                          <div className="px-2 text-xs text-muted-foreground">
                            {t("compareDialog.noMatchingBranches")}
                          </div>
                        )}
                      </CollapsibleContent>
                    </Collapsible>
                  </>
                )}
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={comparing}
                onClick={() => {
                  setCompareTarget(null)
                  setCompareBranchFilter("")
                  setCompareCurrentBranch(null)
                }}
              >
                {tCommon("cancel")}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (open) return
          setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteConfirm.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? t("deleteConfirm.descriptionWithTarget", {
                    kind:
                      deleteTarget.kind === "dir"
                        ? t("deleteConfirm.kindDirectory")
                        : t("deleteConfirm.kindFile"),
                    name: deleteTarget.name,
                  })
                : t("deleteConfirm.descriptionFallback")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>
              {tCommon("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={() => {
                void handleDeleteConfirm()
              }}
            >
              {tCommon("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(rollbackTarget)}
        onOpenChange={(open) => {
          if (open) return
          setRollbackTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("rollbackConfirm.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {rollbackTarget
                ? t("rollbackConfirm.descriptionWithTarget", {
                    name: rollbackTarget.name,
                  })
                : t("rollbackConfirm.descriptionFallback")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={rollingBack}>
              {tCommon("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={rollingBack}
              onClick={() => {
                void handleRollbackConfirm()
              }}
            >
              {t("actions.rollback")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
