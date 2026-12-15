"use client"

import type {
  ButtonHTMLAttributes,
  CSSProperties,
  HTMLAttributes,
  ReactNode,
  Ref,
} from "react"

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"
import {
  ChevronRightIcon,
  FileSymlink,
  FolderGit2,
  FolderOpenIcon,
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
  onSelect?: (path: string) => void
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

// Row indentation is driven by an explicit `depth` passed from the tree renderer
// (a pure-CSS accumulating variable would have to reference itself, which CSS
// treats as a cycle → invalid → zero padding). When a caller provides `depth`,
// the row stays FULL-WIDTH and indents only its CONTENT via padding-left, so the
// hover / selection / drop highlight spans the whole row at any depth. When
// `depth` is omitted (callers that nest purely via <FileTreeFolder> children),
// the classic margin/border/padding wrapper indentation is used, unchanged.
const FILE_TREE_INDENT_STEP_REM = 1
function rowPaddingLeftStyle(
  depth: number | undefined,
  base: CSSProperties | undefined
): CSSProperties | undefined {
  if (depth == null) return base
  return {
    paddingLeft: `calc(${depth} * ${FILE_TREE_INDENT_STEP_REM}rem + 0.5rem)`,
    ...base,
  }
}

/**
 * `tree` 命令式连接线：每层一格，`guides[i]` = 这一层的节点后面还有兄弟。最后一格是行自己
 * （`├─` / `└─`），前面是祖先（`│` / 空）。竖线对齐上一层文件夹图标的中心，线从图标下方长出来。
 */
const GUIDE_LINE_CLASS = "absolute left-[7px] bg-muted-foreground/40"
const FileTreeGuides = ({ guides }: { guides: readonly boolean[] }) =>
  guides.length === 0 ? null : (
    // -my 铺满行的上下内边距，线才连续；-mr 抵消行的 gap，每层缩进固定一格。
    <span aria-hidden className="-my-0.5 -mr-1 flex shrink-0 self-stretch">
      {guides.map((hasNext, level) => {
        const own = level === guides.length - 1
        return (
          <span key={level} data-tree-guide="" className="relative w-3">
            {hasNext ? (
              <span className={cn(GUIDE_LINE_CLASS, "inset-y-0 w-px")} />
            ) : null}
            {own && hasNext ? (
              <span className={cn(GUIDE_LINE_CLASS, "top-1/2 h-px w-1")} />
            ) : null}
            {own && !hasNext ? (
              <span className="absolute left-[7px] top-0 h-1/2 w-1 rounded-bl-[3px] border-b border-l border-muted-foreground/40" />
            ) : null}
          </span>
        )
      })}
    </span>
  )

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
  onSelect?: (path: string) => void
  onExpandedChange?: (expanded: Set<string>) => void
  /** Opt into single-widget roving keyboard focus (see {@link FileTreeContextType.keyboardNavigation}). */
  keyboardNavigation?: boolean
  ref?: Ref<HTMLDivElement>
}

export const FileTree = ({
  expanded: controlledExpanded,
  defaultExpanded = new Set(),
  selectedPath,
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
      togglePath,
      treeId,
      keyboardNavigation,
    }),
    [
      expandedPaths,
      onSelect,
      selectedPath,
      togglePath,
      treeId,
      keyboardNavigation,
    ]
  )

  return (
    <FileTreeContext.Provider value={contextValue}>
      <div
        className={cn(
          "rounded-lg border bg-background font-mono text-sm",
          className
        )}
        {...props}
        role="tree"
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
        <div className="w-max min-w-full">{children}</div>
      </div>
    </FileTreeContext.Provider>
  )
}

interface FileTreeFolderContextType {
  path: string
  name: string
  isExpanded: boolean
}

const FileTreeFolderContext = createContext<FileTreeFolderContextType>({
  isExpanded: false,
  name: "",
  path: "",
})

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
  /**
   * Nesting depth (0 = top level). When provided, the row is rendered
   * full-width and its content is indented via padding-left instead of an
   * inset children wrapper, so the row highlight spans the whole tree at any
   * depth. When omitted, the classic wrapper indentation is used unchanged.
   */
  depth?: number
  /**
   * 用 `tree` 式连接线代替箭头（见 {@link FileTreeGuides}）；缩进由线占位，`depth` 传 0。
   * 展开态靠打开的图标和淡色填充表达。
   */
  guides?: readonly boolean[]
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
  depth,
  guides,
  symlink = false,
  gitSubmodule = false,
  className,
  title,
  children,
  ...props
}: FileTreeFolderProps) => {
  const {
    className: rowClassName,
    style: rowStyle,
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
    onSelect,
    treeId,
    keyboardNavigation,
  } = useContext(FileTreeContext)
  const isExpanded = expandedPaths.has(path)
  const isSelected = selectedPath === path
  const expandedTint =
    guides && isExpanded && "fill-current [fill-opacity:0.18]"

  const handleOpenChange = useCallback(() => {
    togglePath(path)
  }, [togglePath, path])

  const handleSelect = useCallback(() => {
    onSelect?.(path)
  }, [onSelect, path])

  const folderContextValue = useMemo(
    () => ({ isExpanded, name, path }),
    [isExpanded, name, path]
  )

  return (
    <FileTreeFolderContext.Provider value={folderContextValue}>
      <Collapsible onOpenChange={handleOpenChange} open={isExpanded}>
        <div
          className={cn(
            // 放进这个文件夹：连同已展开的子项一起浅色，一眼看出落点范围。
            dropActive && "rounded bg-muted-foreground/10",
            className
          )}
          id={fileTreeRowElementId(treeId, path)}
          aria-selected={isSelected}
          aria-expanded={isExpanded}
          role="treeitem"
          tabIndex={keyboardNavigation ? -1 : 0}
          title={title}
          {...props}
        >
          <CollapsibleTrigger asChild>
            <button
              className={cn(
                "flex w-max min-w-full items-center gap-1 rounded text-left transition-colors",
                depth == null ? "px-2 py-1" : "pr-2 py-0.5",
                // A selected row — or a directory being hovered as a drop target
                // — gets the same static tint with NO hover change; only idle
                // rows show the hover affordance.
                dropActive || isSelected
                  ? "bg-muted-foreground/20"
                  : "hover:bg-muted/50",
                rowClassName
              )}
              style={rowPaddingLeftStyle(depth, rowStyle)}
              onClick={handleSelect}
              type="button"
              // Scroll target for keyboard navigation: the header button (not the
              // outer treeitem, whose box spans the whole expanded subtree and
              // would scroll past the header).
              data-tree-row-path={path}
              data-tree-drop-dir={dropTargetDir}
              title={headerTitle}
              {...rowRest}
              // The header is a native <button> (default tab stop). In roving
              // mode force it out of the tab order so the container stays the
              // single focus host and Enter/Space can't fire on a folder whose
              // DOM focus differs from the active row; otherwise keep any
              // caller-provided tabIndex unchanged.
              tabIndex={keyboardNavigation ? -1 : rowRest.tabIndex}
            >
              {guides ? (
                <FileTreeGuides guides={guides} />
              ) : (
                <ChevronRightIcon
                  className={cn(
                    "size-4 shrink-0 text-muted-foreground transition-transform",
                    isExpanded && "rotate-90"
                  )}
                />
              )}
              <FileTreeIcon>
                {gitSubmodule ? (
                  <FolderGit2
                    className={cn(
                      "size-4 shrink-0 text-chart-3",
                      expandedTint,
                      iconClassName
                    )}
                    aria-hidden
                  />
                ) : symlink ? (
                  <FolderSymlink
                    className={cn(
                      "size-4 shrink-0 text-chart-3",
                      expandedTint,
                      iconClassName
                    )}
                    aria-hidden
                    data-symlink=""
                  />
                ) : (
                  (() => {
                    const folderConfig = getFolderIconConfig(name)
                    const ClosedIcon = folderConfig.icon
                    // 没有箭头时特殊目录也要看得出展开，统一用打开的文件夹。
                    const OpenIcon =
                      folderConfig.openIcon ??
                      (guides ? FolderOpenIcon : folderConfig.icon)
                    return isExpanded ? (
                      <OpenIcon
                        className={cn(
                          "size-4 shrink-0",
                          folderConfig.colorClass,
                          expandedTint,
                          iconClassName
                        )}
                      />
                    ) : (
                      <ClosedIcon
                        className={cn(
                          "size-4 shrink-0",
                          folderConfig.colorClass,
                          iconClassName
                        )}
                      />
                    )
                  })()
                )}
              </FileTreeIcon>
              <FileTreeName className={nameClassName}>{name}</FileTreeName>
              {suffix ? (
                <span
                  className={cn(
                    "ml-auto shrink-0 whitespace-nowrap pl-3 pr-0.5 font-mono text-[0.6875rem] font-medium leading-none text-muted-foreground/60",
                    suffixClassName
                  )}
                >
                  {suffix}
                </span>
              ) : null}
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            {/* With explicit `depth`, descendants indent themselves via
                padding, so this wrapper adds NO left inset (keeping their
                highlights full-width). Without it, fall back to the classic
                margin/border/padding inset. */}
            <div className={depth == null ? "ml-4 border-l pl-2" : undefined}>
              {children}
            </div>
          </CollapsibleContent>
        </div>
      </Collapsible>
    </FileTreeFolderContext.Provider>
  )
}

interface FileTreeFileContextType {
  path: string
  name: string
}

const FileTreeFileContext = createContext<FileTreeFileContextType>({
  name: "",
  path: "",
})

export type FileTreeFileProps = HTMLAttributes<HTMLDivElement> & {
  path: string
  name: string
  icon?: ReactNode
  /** Nesting depth (0 = top level). See {@link FileTreeFolderProps.depth}: when
   *  provided the row is full-width and indents its content via padding. */
  depth?: number
  /** 连接线，见 {@link FileTreeFolderProps.guides}。 */
  guides?: readonly boolean[]
  /**
   * When true (and no custom `icon` is provided), render FileSymlink instead
   * of the default file icon.
   */
  symlink?: boolean
  suffix?: ReactNode
  suffixClassName?: string
}

export const FileTreeFile = ({
  path,
  name,
  icon,
  depth,
  guides,
  symlink = false,
  suffix,
  suffixClassName,
  className,
  style,
  children,
  ...props
}: FileTreeFileProps) => {
  const { selectedPath, onSelect, treeId, keyboardNavigation } =
    useContext(FileTreeContext)
  const isSelected = selectedPath === path

  const handleClick = useCallback(() => {
    onSelect?.(path)
  }, [onSelect, path])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        onSelect?.(path)
      }
    },
    [onSelect, path]
  )

  const fileContextValue = useMemo(() => ({ name, path }), [name, path])

  return (
    <FileTreeFileContext.Provider value={fileContextValue}>
      <div
        className={cn(
          "flex w-max min-w-full cursor-pointer items-center gap-1 rounded transition-colors",
          depth == null ? "px-2 py-1" : "pr-2 py-0.5",
          // Selected rows keep a static tint (no hover change); idle rows show
          // the hover affordance.
          isSelected ? "bg-muted-foreground/20" : "hover:bg-muted/50",
          className
        )}
        style={rowPaddingLeftStyle(depth, style)}
        id={fileTreeRowElementId(treeId, path)}
        data-tree-row-path={path}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        aria-selected={isSelected}
        role="treeitem"
        tabIndex={keyboardNavigation ? -1 : 0}
        {...props}
      >
        {children ?? (
          <>
            {guides ? (
              <FileTreeGuides guides={guides} />
            ) : (
              /* Spacer for alignment */
              <span className="size-4" />
            )}
            <FileTreeIcon>
              {icon ??
                (symlink ? (
                  <FileSymlink
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden
                    data-symlink=""
                  />
                ) : (
                  (() => {
                    const fileConfig = getFileIconConfig(name)
                    const ResolvedIcon = fileConfig.icon
                    return (
                      <ResolvedIcon
                        className={cn("size-4 shrink-0", fileConfig.colorClass)}
                      />
                    )
                  })()
                ))}
            </FileTreeIcon>
            <FileTreeName>{name}</FileTreeName>
            {suffix ? (
              <span
                className={cn(
                  "ml-auto shrink-0 pl-3 pr-0.5 font-mono text-[0.6875rem] font-medium leading-none",
                  suffixClassName
                )}
                aria-hidden
              >
                {suffix}
              </span>
            ) : null}
          </>
        )}
      </div>
    </FileTreeFileContext.Provider>
  )
}

export type FileTreeIconProps = HTMLAttributes<HTMLSpanElement>

export const FileTreeIcon = ({
  className,
  children,
  ...props
}: FileTreeIconProps) => (
  <span className={cn("shrink-0", className)} {...props}>
    {children}
  </span>
)

export type FileTreeNameProps = HTMLAttributes<HTMLSpanElement>

export const FileTreeName = ({
  className,
  children,
  ...props
}: FileTreeNameProps) => (
  <span className={cn("shrink-0 whitespace-nowrap", className)} {...props}>
    {children}
  </span>
)
