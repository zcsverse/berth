"use client"

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import { isLocalDesktop, revealItemInDir } from "@/lib/platform"
import { useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import { joinFsPath } from "@/lib/files/path-utils"
import { toErrorMessage } from "@/lib/app-error"
import { cn, copyTextFromMenu } from "@/lib/utils"
import type { FileTreeNode } from "@/lib/types"
import {
  FileTreeFolder,
  FileTreeFile,
} from "@/components/ai-elements/file-tree"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { RowMore } from "@/components/ui/list-row"
import { readPasteEntries } from "@/hooks/workspace/use-paste-file-tree-entry"
import { deviceOf, hostPath } from "@/lib/transport/device"
import type { FileTreeClipboardEntry } from "@/stores/file-tree-clipboard-store"
import { parentDir } from "@/components/layout/file-tree/path-utils"
import {
  classifyGitFileState,
  getGitFileDecoration,
} from "@/components/layout/file-tree/git-file-state"

export async function copyPathToClipboard(
  absolutePath: string | string[],
  failure: string
) {
  // copyTextFromMenu defers the write until this context menu has closed, so
  // the execCommand clipboard fallback works in non-secure web contexts.
  const ok = await copyTextFromMenu(
    [absolutePath].flat().map(hostPath).join("\n")
  )
  if (!ok) toast.error(failure)
}
const GITIGNORE_MUTED_CLASS = "text-muted-foreground/55"

/**
 * 拖动中的放置目录（相对路径；`""` = 项目根），没有合法落点时为 null。由树统一判定后广播给各行：
 * 树内拖动来自容器的 dragover，系统拖动来自桌面拖放事件。
 */
export const DropDirContext = createContext<string | null>(null)

/** 选中了多行时给出它们；在其中一行上右键，菜单作用于全部。 */
export interface TreeMultiSelection {
  paths: ReadonlySet<string>
  /** 复制、删除的项数：所在目录也选中的不另算。 */
  count: number
  onCopy: () => void
  onCopyPaths: () => void
  onDelete: () => void
}
export const TreeMultiSelectionContext =
  createContext<TreeMultiSelection | null>(null)

function MultiSelectionMenuContent({
  selection,
}: {
  selection: TreeMultiSelection
}) {
  const t = useTranslations("Folder.fileTreeTab")
  const { count } = selection
  return (
    <ContextMenuContent>
      <ContextMenuItem onSelect={selection.onCopy}>
        {t("copyCount", { count })}
      </ContextMenuItem>
      <ContextMenuItem onSelect={selection.onCopyPaths}>
        {t("copyPathCount", { count: selection.paths.size })}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={selection.onDelete} variant="destructive">
        {t("deleteCount", { count })}
      </ContextMenuItem>
    </ContextMenuContent>
  )
}

/** 菜单里的「新建 → 文件 / 目录」；`parent` 是建在哪个目录下，`""` 为项目根。 */
export function NewEntryMenuItem({
  parent,
  onCreate,
}: {
  parent: string
  onCreate: (parentPath: string, kind: "file" | "dir") => void
}) {
  const t = useTranslations("Folder.fileTreeTab")
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>{t("new")}</ContextMenuSubTrigger>
      <ContextMenuSubContent>
        <ContextMenuItem onSelect={() => onCreate(parent, "file")}>
          {t("newFile")}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => onCreate(parent, "dir")}>
          {t("newDirectory")}
        </ContextMenuItem>
      </ContextMenuSubContent>
    </ContextMenuSub>
  )
}

export interface FileActionTarget {
  kind: "file" | "dir"
  path: string
  name: string
}

export function applyCompactDragImage(event: React.DragEvent, name: string) {
  if (typeof document === "undefined") return
  const chip = document.createElement("div")
  chip.textContent = name
  chip.setAttribute("aria-hidden", "true")
  chip.className =
    "pointer-events-none max-w-[16rem] truncate rounded-md border bg-background px-2 py-0.5 text-xs text-foreground"
  chip.style.position = "fixed"
  chip.style.top = "-1000px"
  chip.style.left = "-1000px"
  document.body.appendChild(chip)
  event.dataTransfer.setDragImage(chip, 12, 12)
  // Remove once the browser has snapshotted it for the ghost.
  window.setTimeout(() => {
    chip.remove()
  }, 0)
}

/**
 * 拖动原生图标（系统拖动不走 setDragImage）：与 {@link applyCompactDragImage} 同样的小标签。
 */
export function compactDragImagePng(name: string): string {
  const style = getComputedStyle(document.body)
  const canvas = document.createElement("canvas")
  const context = canvas.getContext("2d")
  if (!context) return canvas.toDataURL("image/png")
  const font = `12px ${style.fontFamily}`
  context.font = font
  const width = Math.min(context.measureText(name).width, 256)
  canvas.width = Math.ceil(width + 16)
  canvas.height = 22
  // 改尺寸会重置画布状态：字体要重设。
  context.font = font
  context.fillStyle = style.backgroundColor
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.fillStyle = style.color
  context.textBaseline = "middle"
  context.fillText(name, 8, canvas.height / 2, width)
  return canvas.toDataURL("image/png")
}

/** 每一行的拖动入口；放置由树的容器统一处理（按 `data-tree-drop-dir` 命中）。 */
export interface TreeDndHandlers {
  /** Begin dragging `node`: stash it as the source and write the drag payload
   *  (so the composer can read a file reference off the same drag). */
  onEntryDragStart: (event: React.DragEvent, node: FileTreeNode) => void
  /** End the current drag (drop or cancel) — clears the source. */
  onEntryDragEnd: () => void
}

interface RenderNodeProps {
  node: FileTreeNode
  expandedPaths: ReadonlySet<string>
  workspacePath: string
  dnd: TreeDndHandlers
  gitEnabled: boolean
  gitStatusByPath: ReadonlyMap<string, string>
  /** 含有变更的目录 → 代表它的状态码（{@link gitDirStatuses}）。 */
  gitStatusByDir: ReadonlyMap<string, string>
  untrackedDirPaths: ReadonlySet<string>
  gitSubmodulePaths: ReadonlySet<string>
  ancestorGitignoreIgnored: boolean
  ancestorUntracked: boolean
  onOpenFileDiff: (path: string) => void
  onOpenDirDiff: (path: string) => void
  onRequestCompareWithBranch: (target: FileActionTarget) => void
  onRequestRollback: (target: FileActionTarget) => void
  onOpenDirInTerminal: (dirPath: string, fileName: string) => Promise<void>
  onRequestAddToVcs: (target: FileActionTarget) => void
  onRequestRename: (target: FileActionTarget) => void
  onRequestCreate: (parentPath: string, kind: "file" | "dir") => void
  onRequestDelete: (target: FileActionTarget) => void
  onCopyEntry: (target: FileActionTarget) => void
  /** 粘贴进这个目录（相对路径；`""` = 项目根）。 */
  onPasteInto: (destDir: string) => void
}

export function RenderNode({
  node,
  expandedPaths,
  workspacePath,
  dnd,
  gitEnabled,
  gitStatusByPath,
  gitStatusByDir,
  untrackedDirPaths,
  gitSubmodulePaths,
  ancestorGitignoreIgnored,
  ancestorUntracked,
  onOpenFileDiff,
  onOpenDirDiff,
  onRequestCompareWithBranch,
  onRequestRollback,
  onOpenDirInTerminal,
  onRequestAddToVcs,
  onRequestCreate,
  onRequestRename,
  onRequestDelete,
  onCopyEntry,
  onPasteInto,
}: RenderNodeProps) {
  const t = useTranslations("Folder.fileTreeTab")
  const tCommon = useTranslations("Folder.common")
  // `dragging` dims this row while it is the drag source.
  const [dragging, setDragging] = useState(false)
  const dropDir = useContext(DropDirContext)
  const multi = useContext(TreeMultiSelectionContext)
  const multiMenu = multi?.paths.has(node.path) ? (
    <MultiSelectionMenuContent selection={multi} />
  ) : null
  const isGitignoreIgnored = ancestorGitignoreIgnored || node.ignored === true
  // 对方项目的路径在本机的文件管理器里打不开。
  const isDeviceProject = deviceOf(workspacePath) !== 0

  const systemExplorerLabel =
    typeof navigator === "undefined"
      ? t("openInFileManager")
      : (() => {
          const platform =
            `${navigator.platform} ${navigator.userAgent}`.toLowerCase()
          if (platform.includes("mac")) return t("openInFinder")
          if (platform.includes("win")) return t("openInExplorer")
          return t("openInFileManager")
        })()

  if (node.kind === "file") {
    const gitStatusCode =
      gitStatusByPath.get(node.path) ?? (ancestorUntracked ? "??" : undefined)
    const gitDecoration = getGitFileDecoration(gitStatusCode)
    const absolutePath = joinFsPath(workspacePath, node.path)
    const isGitMenuDisabled = !gitEnabled || isGitignoreIgnored

    const handleOpenInSystemExplorer = async () => {
      try {
        await revealItemInDir(absolutePath)
      } catch (error) {
        const message = toErrorMessage(error)
        toast.error(t("toasts.openDirectoryFailed"), { description: message })
      }
    }

    const isSymlink = Boolean(node.linkTarget)
    const symlinkTitle = node.linkTarget
      ? t("symlinkTooltip", { target: node.linkTarget })
      : undefined

    return (
      <ContextMenu>
        <ContextMenuTrigger>
          <FileTreeFile
            path={node.path}
            name={node.name}
            symlink={isSymlink}
            title={symlinkTitle ? `${node.path}\n${symlinkTitle}` : node.path}
            className={cn(
              isGitignoreIgnored && GITIGNORE_MUTED_CLASS,
              dragging && "opacity-70"
            )}
            nameClassName={gitDecoration?.className}
            suffix={gitDecoration?.badge}
            suffixClassName={gitDecoration?.className}
            actions={<RowMore tabIndex={-1} />}
            // 放在文件行上 = 放进它所在的目录（放回原位就是同目录，不移动）。
            data-tree-drop-dir={parentDir(node.path)}
            draggable
            onDragStart={(event) => {
              dnd.onEntryDragStart(event, node)
              // 对方文件改走系统拖动：HTML5 拖动已取消，不会有 dragend。
              setDragging(!event.defaultPrevented)
            }}
            onDragEnd={() => {
              setDragging(false)
              dnd.onEntryDragEnd()
            }}
          />
        </ContextMenuTrigger>
        {multiMenu ?? (
          <ContextMenuContent>
            {/* 建在这个文件旁边 */}
            <NewEntryMenuItem
              parent={parentDir(node.path)}
              onCreate={onRequestCreate}
            />
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => onCopyEntry(node)}>
              {t("copy")}
            </ContextMenuItem>
            <PasteMenuItem onPaste={() => onPasteInto(parentDir(node.path))} />
            <ContextMenuItem
              onSelect={() =>
                void copyPathToClipboard(
                  absolutePath,
                  t("toasts.copyPathFailed")
                )
              }
            >
              {t("copyPath")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => onRequestRename(node)}>
              {tCommon("rename")}
            </ContextMenuItem>
            {isDeviceProject || !isLocalDesktop() ? null : (
              <ContextMenuItem
                onSelect={() => void handleOpenInSystemExplorer()}
              >
                {systemExplorerLabel}
              </ContextMenuItem>
            )}
            <ContextMenuSub>
              <ContextMenuSubTrigger disabled={isGitMenuDisabled}>
                {t("git")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                <ContextMenuItem
                  onSelect={() => onRequestAddToVcs(node)}
                  disabled={
                    isGitMenuDisabled ||
                    classifyGitFileState(gitStatusCode ?? "") !== "untracked"
                  }
                >
                  {t("actions.addToVcs")}
                </ContextMenuItem>
                <ContextMenuItem
                  onSelect={() => onOpenFileDiff(node.path)}
                  disabled={isGitMenuDisabled}
                >
                  {tCommon("viewDiff")}
                </ContextMenuItem>
                <ContextMenuItem
                  onSelect={() => onRequestCompareWithBranch(node)}
                  disabled={isGitMenuDisabled}
                >
                  {t("compareWithBranch")}
                </ContextMenuItem>
                <ContextMenuItem
                  variant="destructive"
                  onSelect={() => onRequestRollback(node)}
                  disabled={isGitMenuDisabled}
                >
                  {t("actions.rollback")}
                </ContextMenuItem>
              </ContextMenuSubContent>
            </ContextMenuSub>
            <ContextMenuSeparator />
            <ContextMenuItem
              onSelect={() => onRequestDelete(node)}
              variant="destructive"
            >
              {tCommon("delete")}
            </ContextMenuItem>
          </ContextMenuContent>
        )}
      </ContextMenu>
    )
  }

  const absolutePath = joinFsPath(workspacePath, node.path)
  const isThisDirUntracked =
    ancestorUntracked || untrackedDirPaths.has(node.path)
  const dirDecoration = isGitignoreIgnored
    ? null
    : getGitFileDecoration(
        isThisDirUntracked
          ? "??"
          : (gitStatusByDir.get(node.path) ?? gitStatusByPath.get(node.path))
      )
  const isGitSubmodule = gitSubmodulePaths.has(node.path)
  // 嵌套 git 仓库（后端 isRepo 标记：含 .git 的目录，非 submodule 也能识别）。
  const isNestedRepo = node.kind === "dir" && node.isRepo === true
  const isRepoDir = isGitSubmodule || isNestedRepo
  const repoDirLabel = isNestedRepo ? t("nestedRepo") : t("gitSubmodule")
  const isGitMenuDisabled = !gitEnabled || isGitignoreIgnored
  const shouldRenderChildren = expandedPaths.has(node.path)

  const handleOpenDirInSystemExplorer = async () => {
    try {
      await revealItemInDir(absolutePath)
    } catch (error) {
      const message = toErrorMessage(error)
      toast.error(t("toasts.openDirectoryFailed"), { description: message })
    }
  }

  const title = [
    node.path,
    isRepoDir
      ? repoDirLabel
      : node.linkTarget
        ? t("symlinkTooltip", { target: node.linkTarget })
        : null,
    dirDecoration ? t("hasChanges") : null,
  ]
    .filter(Boolean)
    .join("\n")

  return (
    <ContextMenu>
      <ContextMenuTrigger>
        <FileTreeFolder
          path={node.path}
          name={node.name}
          symlink={Boolean(node.linkTarget)}
          nameClassName={
            isGitignoreIgnored
              ? GITIGNORE_MUTED_CLASS
              : dirDecoration?.className
          }
          gitSubmodule={isRepoDir}
          iconClassName={isGitignoreIgnored ? GITIGNORE_MUTED_CLASS : undefined}
          dropActive={dropDir === node.path}
          dropTargetDir={node.path}
          actions={<RowMore tabIndex={-1} />}
          rowProps={{
            draggable: true,
            className: dragging ? "opacity-70" : undefined,
            title,
            onDragStart: (event) => {
              dnd.onEntryDragStart(event, node)
              setDragging(!event.defaultPrevented)
            },
            onDragEnd: () => {
              setDragging(false)
              dnd.onEntryDragEnd()
            },
          }}
        >
          {shouldRenderChildren
            ? node.children.map((child) => (
                <RenderNode
                  key={child.path}
                  node={child}
                  expandedPaths={expandedPaths}
                  workspacePath={workspacePath}
                  dnd={dnd}
                  gitEnabled={gitEnabled}
                  gitStatusByPath={gitStatusByPath}
                  gitStatusByDir={gitStatusByDir}
                  untrackedDirPaths={untrackedDirPaths}
                  gitSubmodulePaths={gitSubmodulePaths}
                  ancestorGitignoreIgnored={isGitignoreIgnored}
                  ancestorUntracked={isThisDirUntracked}
                  onOpenFileDiff={onOpenFileDiff}
                  onOpenDirDiff={onOpenDirDiff}
                  onRequestCompareWithBranch={onRequestCompareWithBranch}
                  onRequestRollback={onRequestRollback}
                  onOpenDirInTerminal={onOpenDirInTerminal}
                  onRequestCreate={onRequestCreate}
                  onRequestAddToVcs={onRequestAddToVcs}
                  onRequestRename={onRequestRename}
                  onRequestDelete={onRequestDelete}
                  onCopyEntry={onCopyEntry}
                  onPasteInto={onPasteInto}
                />
              ))
            : null}
        </FileTreeFolder>
      </ContextMenuTrigger>
      {multiMenu ?? (
        <ContextMenuContent>
          <NewEntryMenuItem parent={node.path} onCreate={onRequestCreate} />
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => onCopyEntry(node)}>
            {t("copy")}
          </ContextMenuItem>
          <PasteMenuItem onPaste={() => onPasteInto(node.path)} />
          <ContextMenuItem
            onSelect={() =>
              void copyPathToClipboard(absolutePath, t("toasts.copyPathFailed"))
            }
          >
            {t("copyPath")}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => onRequestRename(node)}>
            {tCommon("rename")}
          </ContextMenuItem>
          {isDeviceProject || !isLocalDesktop() ? null : (
            <ContextMenuItem
              onSelect={() => void handleOpenDirInSystemExplorer()}
            >
              {systemExplorerLabel}
            </ContextMenuItem>
          )}
          <ContextMenuItem
            onSelect={() => void onOpenDirInTerminal(absolutePath, node.name)}
          >
            {t("openInTerminal")}
          </ContextMenuItem>
          <ContextMenuSub>
            <ContextMenuSubTrigger disabled={isGitMenuDisabled}>
              {t("git")}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem
                onSelect={() => onRequestAddToVcs(node)}
                disabled={isGitMenuDisabled}
              >
                {t("actions.addToVcs")}
              </ContextMenuItem>
              <ContextMenuItem
                onSelect={() => onOpenDirDiff(node.path)}
                disabled={isGitMenuDisabled}
              >
                {tCommon("viewDiff")}
              </ContextMenuItem>
              <ContextMenuItem
                onSelect={() => onRequestCompareWithBranch(node)}
                disabled={isGitMenuDisabled}
              >
                {t("compareWithBranch")}
              </ContextMenuItem>
              <ContextMenuItem
                variant="destructive"
                onSelect={() => onRequestRollback(node)}
                disabled={isGitMenuDisabled}
              >
                {t("actions.rollback")}
              </ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
          <ContextMenuSeparator />
          <ContextMenuItem
            onSelect={() => onRequestDelete(node)}
            variant="destructive"
          >
            {tCommon("delete")}
          </ContextMenuItem>
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}

/** 文件树的「粘贴」：菜单打开时才挂载，这时才读剪贴板；没有可粘贴的文件时禁用。 */
/** 菜单项组件：右键菜单与下拉菜单的 Item 都满足它。 */
export type MenuItemComponent = ComponentType<{
  disabled?: boolean
  onSelect?: () => void
  children?: ReactNode
}>

export function PasteMenuItem({
  onPaste,
  Item = ContextMenuItem,
}: {
  onPaste: () => void
  Item?: MenuItemComponent
}) {
  const t = useTranslations("Folder.fileTreeTab")
  const [entries, setEntries] = useState<FileTreeClipboardEntry[]>([])
  useEffect(() => {
    let disposed = false
    void readPasteEntries().then((next) => {
      if (!disposed) setEntries(next)
    })
    return () => {
      disposed = true
    }
  }, [])
  const label =
    entries.length === 0
      ? t("paste")
      : entries.length === 1
        ? t("pasteNamed", { name: entries[0].name })
        : t("pasteCount", { count: entries.length })
  return (
    <Item disabled={entries.length === 0} onSelect={onPaste}>
      {label}
    </Item>
  )
}
