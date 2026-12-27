"use client"

import type {
  ButtonHTMLAttributes,
  HTMLAttributes,
  ReactNode,
  SyntheticEvent,
  Ref,
} from "react"

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"
import {
  LIST_ROW_ACTIONS,
  LIST_ROW_MAIN,
  LIST_ROW_STATUS,
  listRowClass,
  listRowIndent,
  MiddleTruncate,
} from "@/components/ui/list-row"
import {
  ChevronRightIcon,
  FileSymlink,
  FolderGit2,
  FolderSymlink,
} from "lucide-react"
import {
  getFileIconConfig,
  getFolderIconConfig,
} from "@/components/ai-elements/file-tree-icons"
import {
  createContext,
  useCallback,
  useContext,
  useId,
  useMemo,
  useState,
} from "react"

interface FileTreeContextType {
  expandedPaths: Set<string>
  togglePath: (path: string) => void
  selectedPath?: string
  selectedPaths?: ReadonlySet<string>
  onSelect?: (path: string, event?: SyntheticEvent) => void
  /** Per-instance id namespace so row element ids stay unique across trees. */
  treeId: string
  /**
   * When true the tree is a single roving-focus widget: the container is the
   * focus host (arrow keys handled by the consumer's `onKeyDown`) and rows drop
   * out of the tab order. Off by default, so every other consumer of these
   * primitives keeps its previous per-row `tabIndex={0}` behavior unchanged.
   */
  keyboardNavigation: boolean
}

/**
 * Stable DOM id for a row, used both as the row element's `id` and as the
 * container's `aria-activedescendant` target. `encodeURIComponent` keeps
 * arbitrary paths id-safe (no spaces) and identical on both sides.
 */
export function fileTreeRowElementId(treeId: string, path: string): string {
  return `${treeId}-row-${encodeURIComponent(path)}`
}

/**
 * 缩进与项目树一致（`listRowIndent`），层级由 {@link FileTreeFolder} 经 context 往下传。
 * 名称放不下时从中间省略；层级很深时给行留出最小宽度，容器可横向滚动。
 */
function rowStyle(depth: number, chevron: boolean) {
  return {
    paddingLeft: listRowIndent(depth, chevron),
    minWidth: `${depth + 10}rem`,
  }
}

const FileTreeDepthContext = createContext(0)

// Default noop for context default value
// oxlint-disable-next-line eslint(no-empty-function)
const noop = () => {}

const FileTreeContext = createContext<FileTreeContextType>({
  // oxlint-disable-next-line eslint-plugin-unicorn(no-new-builtin)
  expandedPaths: new Set(),
  togglePath: noop,
  treeId: "",
  keyboardNavigation: false,
})

export type FileTreeProps = Omit<HTMLAttributes<HTMLDivElement>, "onSelect"> & {
  expanded?: Set<string>
  defaultExpanded?: Set<string>
  selectedPath?: string
  /** 可多选的树：高亮这些行，`selectedPath` 只表示方向键所在的行。 */
  selectedPaths?: ReadonlySet<string>
  /** 目录行的点击里 `preventDefault` 就不展开 / 收起。 */
  onSelect?: (path: string, event?: SyntheticEvent) => void
  onExpandedChange?: (expanded: Set<string>) => void
  /** Opt into single-widget roving keyboard focus (see {@link FileTreeContextType.keyboardNavigation}). */
  keyboardNavigation?: boolean
  ref?: Ref<HTMLDivElement>
}

export const FileTree = ({
  expanded: controlledExpanded,
  defaultExpanded = new Set(),
  selectedPath,
  selectedPaths,
  onSelect,
  onExpandedChange,
  keyboardNavigation = false,
  className,
  children,
  ref,
  ...props
}: FileTreeProps) => {
  const treeId = useId()
  const [internalExpanded, setInternalExpanded] = useState(defaultExpanded)
  const expandedPaths = controlledExpanded ?? internalExpanded

  const togglePath = useCallback(
    (path: string) => {
      const newExpanded = new Set(expandedPaths)
      if (newExpanded.has(path)) {
        newExpanded.delete(path)
      } else {
        newExpanded.add(path)
      }
      setInternalExpanded(newExpanded)
      onExpandedChange?.(newExpanded)
    },
    [expandedPaths, onExpandedChange]
  )

  const contextValue = useMemo(
    () => ({
      expandedPaths,
      onSelect,
      selectedPath,
      selectedPaths,
      togglePath,
      treeId,
      keyboardNavigation,
    }),
    [
      expandedPaths,
      onSelect,
      selectedPath,
      selectedPaths,
      togglePath,
      treeId,
      keyboardNavigation,
    ]
  )

  return (
    <FileTreeContext.Provider value={contextValue}>
      <div
        className={cn(
          "rounded-lg border bg-background text-[0.8125rem]",
          className
        )}
        {...props}
        role="tree"
        aria-multiselectable={selectedPaths ? true : undefined}
        ref={ref}
        // In roving mode the container is the single tab stop and points at the
        // active row via aria-activedescendant; otherwise honor any caller
        // tabIndex verbatim (unchanged from before).
        tabIndex={keyboardNavigation ? (props.tabIndex ?? 0) : props.tabIndex}
        aria-activedescendant={
          keyboardNavigation && selectedPath != null
            ? fileTreeRowElementId(treeId, selectedPath)
            : undefined
        }
      >
        <div className="min-w-full">{children}</div>
      </div>
    </FileTreeContext.Provider>
  )
}

export type FileTreeFolderProps = HTMLAttributes<HTMLDivElement> & {
  path: string
  name: string
  nameClassName?: string
  iconClassName?: string
  suffix?: ReactNode
  suffixClassName?: string
  /**
   * Props applied to the folder's header row (the trigger button) — e.g.
   * `draggable` and drag/drop handlers for file-tree DnD. Placed on the header
   * (not the outer wrapper, which also contains the child rows) so a drop
   * targets THIS folder rather than its whole subtree. `onClick`/`type` are
   * owned by the folder and are not overridable here.
   */
  rowProps?: ButtonHTMLAttributes<HTMLButtonElement>
  /** Render a drop-target highlight on the header row and, more faintly, on the
   *  expanded subtree (a valid DnD drop would land in this folder). */
  dropActive?: boolean
  /**
   * Marks this folder's header row as a directory drop zone for file-tree DnD,
   * tagging it with `data-tree-drop-dir` set to this value (the destination
   * path relative to the workspace root; `""` for the root row). Desktop
   * file-drop events hit-test their coordinates against these markers. Omit on
   * non-DnD trees.
   */
  dropTargetDir?: string
  /** 右侧操作：悬停时替换 `suffix`。 */
  actions?: ReactNode
  /**
   * When true, render the folder as a symlink (FolderSymlink icon). Used for
   * workspace-internal directory links (e.g. shared tool state).
   */
  symlink?: boolean
  gitSubmodule?: boolean
}

export const FileTreeFolder = ({
  path,
  name,
  nameClassName,
  iconClassName,
  suffix,
  suffixClassName,
  rowProps,
  dropActive,
  dropTargetDir,
  actions,
  symlink = false,
  gitSubmodule = false,
  className,
  title,
  children,
  ...props
}: FileTreeFolderProps) => {
  const {
    className: rowClassName,
    title: rowTitle,
    ...rowRest
  } = rowProps ?? {}
  // Prefer a row-level title (e.g. symlink target) so the header button itself
  // exposes the tooltip, not only the outer treeitem wrapper.
  const headerTitle = rowTitle ?? title
  const {
    expandedPaths,
    togglePath,
    selectedPath,
    selectedPaths,
    onSelect,
    treeId,
    keyboardNavigation,
  } = useContext(FileTreeContext)
  const isExpanded = expandedPaths.has(path)
  const isSelected = selectedPaths?.has(path) ?? selectedPath === path
  const depth = useContext(FileTreeDepthContext)

  const folderConfig = getFolderIconConfig(name)
  const FolderIcon = gitSubmodule
    ? FolderGit2
    : symlink
      ? FolderSymlink
      : isExpanded && folderConfig.openIcon
        ? folderConfig.openIcon
        : folderConfig.icon
  const iconColor =
    gitSubmodule || symlink ? "text-chart-3" : folderConfig.colorClass

  const handleOpenChange = useCallback(() => {
    togglePath(path)
  }, [togglePath, path])

  const handleSelect = useCallback(
    (event: SyntheticEvent) => onSelect?.(path, event),
    [onSelect, path]
  )

  return (
    <Collapsible onOpenChange={handleOpenChange} open={isExpanded}>
      <div
        className={cn(
          // 放进这个文件夹：连同已展开的子项一起浅色，一眼看出落点范围。
          dropActive && "rounded-md bg-muted-foreground/10",
          className
        )}
        id={fileTreeRowElementId(treeId, path)}
        aria-selected={isSelected}
        aria-expanded={isExpanded}
        role="treeitem"
        tabIndex={keyboardNavigation ? -1 : 0}
        {...props}
      >
        <div
          className={listRowClass(
            isSelected,
            cn(dropActive && "bg-muted-foreground/20", rowClassName)
          )}
          style={{ minWidth: rowStyle(depth, true).minWidth }}
          data-tree-drop-dir={dropTargetDir}
        >
          <CollapsibleTrigger asChild>
            <button
              className={LIST_ROW_MAIN}
              style={{ paddingLeft: rowStyle(depth, true).paddingLeft }}
              onClick={handleSelect}
              type="button"
              aria-label={name}
              // Scroll target for keyboard navigation: the header button (not the
              // outer treeitem, whose box spans the whole expanded subtree and
              // would scroll past the header).
              data-tree-row-path={path}
              title={headerTitle}
              {...rowRest}
              // The header is a native <button> (default tab stop). In roving
              // mode force it out of the tab order so the container stays the
              // single focus host and Enter/Space can't fire on a folder whose
              // DOM focus differs from the active row; otherwise keep any
              // caller-provided tabIndex unchanged.
              tabIndex={keyboardNavigation ? -1 : rowRest.tabIndex}
            >
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-3 shrink-0 text-muted-foreground transition-transform",
                  isExpanded && "rotate-90"
                )}
              />
              <FolderIcon
                aria-hidden
                data-symlink={symlink && !gitSubmodule ? "" : undefined}
                className={cn("size-[1rem] shrink-0", iconColor, iconClassName)}
              />
              <MiddleTruncate text={name} className={nameClassName} />
            </button>
          </CollapsibleTrigger>
          {suffix ? (
            <span
              className={cn(
                actions ? LIST_ROW_STATUS : "shrink-0 pr-2",
                "text-[0.6875rem] text-muted-foreground",
                suffixClassName
              )}
            >
              {suffix}
            </span>
          ) : null}
          {actions ? <span className={LIST_ROW_ACTIONS}>{actions}</span> : null}
        </div>
        <CollapsibleContent>
          <FileTreeDepthContext.Provider value={depth + 1}>
            {children}
          </FileTreeDepthContext.Provider>
        </CollapsibleContent>
      </div>
    </Collapsible>
  )
}

export type FileTreeFileProps = HTMLAttributes<HTMLDivElement> & {
  path: string
  name: string
  icon?: ReactNode
  /**
   * When true (and no custom `icon` is provided), render FileSymlink instead
   * of the default file icon.
   */
  symlink?: boolean
  nameClassName?: string
  suffix?: ReactNode
  suffixClassName?: string
  /** 右侧操作：悬停时替换 `suffix`。 */
  actions?: ReactNode
}

export const FileTreeFile = ({
  path,
  name,
  icon,
  symlink = false,
  nameClassName,
  suffix,
  suffixClassName,
  actions,
  className,
  style,
  children,
  ...props
}: FileTreeFileProps) => {
  const { selectedPath, selectedPaths, onSelect, treeId, keyboardNavigation } =
    useContext(FileTreeContext)
  const isSelected = selectedPaths?.has(path) ?? selectedPath === path
  const depth = useContext(FileTreeDepthContext)
  const fileConfig = getFileIconConfig(name)
  const ResolvedIcon = symlink ? FileSymlink : fileConfig.icon

  const handleClick = useCallback(
    (event: SyntheticEvent) => onSelect?.(path, event),
    [onSelect, path]
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget) return
      if (e.key === "Enter" || e.key === " ") {
        onSelect?.(path)
      }
    },
    [onSelect, path]
  )

  return (
    <div
      className={listRowClass(isSelected, className)}
      style={{ ...rowStyle(depth, false), ...style }}
      id={fileTreeRowElementId(treeId, path)}
      data-tree-row-path={path}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      aria-label={children ? undefined : name}
      aria-selected={isSelected}
      role="treeitem"
      tabIndex={keyboardNavigation ? -1 : 0}
      {...props}
    >
      {children ?? (
        <>
          <span className="flex min-w-0 flex-1 items-center gap-2 pr-2">
            {icon ?? (
              <ResolvedIcon
                aria-hidden
                data-symlink={symlink ? "" : undefined}
                className={cn(
                  "size-[1rem] shrink-0",
                  symlink ? "text-muted-foreground" : fileConfig.colorClass
                )}
              />
            )}
            <MiddleTruncate text={name} className={nameClassName} />
          </span>
          {suffix ? (
            <span
              className={cn(
                actions ? LIST_ROW_STATUS : "shrink-0 pr-2",
                "text-[0.6875rem] font-semibold",
                suffixClassName
              )}
              aria-hidden
            >
              {suffix}
            </span>
          ) : null}
          {actions ? <span className={LIST_ROW_ACTIONS}>{actions}</span> : null}
        </>
      )}
    </div>
  )
}
