"use client"

import { type ReactElement, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronsDownUp, ChevronsUpDown } from "lucide-react"
import {
  FileTree,
  FileTreeFile,
  FileTreeFolder,
} from "@/components/ai-elements/file-tree"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
} from "@/components/layout/sidebar/sidebar-header"
import {
  getGitFileDecoration,
  gitDirStatuses,
} from "@/components/layout/file-tree/git-file-state"
import { RowMore } from "@/components/ui/list-row"
import type { GitLogFileChange } from "@/lib/types"

/**
 * 「变更」视图的文件树：按目录分组、单子目录链压缩，目录默认折叠，刷新时保留展开状态；
 * 文件右侧是 `git-file-state` 的 U/M/A/D/R，增减行数在悬停提示里。点击看 diff，右键或 ⋯「查看差异 / 打开文件」。
 */

type GitFileTreeDirNode = {
  kind: "dir"
  name: string
  path: string
  children: GitFileTreeNode[]
}

type GitFileTreeFileNode = {
  kind: "file"
  name: string
  path: string
  change: GitLogFileChange
}

type GitFileTreeNode = GitFileTreeDirNode | GitFileTreeFileNode

interface MutableGitFileTreeDirNode {
  kind: "dir"
  name: string
  path: string
  children: Map<string, MutableGitFileTreeDirNode | GitFileTreeFileNode>
}

function normalizePathSegments(path: string): string[] {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  if (!normalized) return []
  return normalized.split("/").filter(Boolean)
}

function toSortedTreeNodes(dir: MutableGitFileTreeDirNode): GitFileTreeNode[] {
  return Array.from(dir.children.values())
    .map<GitFileTreeNode>((node) => {
      if (node.kind === "file") return node
      return {
        kind: "dir" as const,
        name: node.name,
        path: node.path,
        children: toSortedTreeNodes(node),
      }
    })
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    })
}

// 合并 "dir/dir/dir" 链：目录只有一个子目录时并成一行。
function compressDir(node: GitFileTreeDirNode): GitFileTreeDirNode {
  let next: GitFileTreeDirNode = {
    ...node,
    children: node.children.map((child) =>
      child.kind === "file" ? child : compressDir(child)
    ),
  }
  while (next.children.length === 1 && next.children[0].kind === "dir") {
    const only = next.children[0]
    next = { ...only, name: `${next.name}/${only.name}` }
  }
  return next
}

function buildGitFileTree(files: GitLogFileChange[]): GitFileTreeNode[] {
  const root: MutableGitFileTreeDirNode = {
    kind: "dir",
    name: "",
    path: "",
    children: new Map(),
  }

  for (const change of files) {
    const segments = normalizePathSegments(change.path)
    if (segments.length === 0) continue

    let current = root
    for (const [index, segment] of segments.entries()) {
      const nodePath = segments.slice(0, index + 1).join("/")
      const isLeaf = index === segments.length - 1

      if (isLeaf) {
        current.children.set(`file:${nodePath}`, {
          kind: "file",
          name: segment,
          path: nodePath,
          change,
        })
        continue
      }

      const dirKey = `dir:${nodePath}`
      const existing = current.children.get(dirKey)
      if (existing && existing.kind === "dir") {
        current = existing
        continue
      }

      const nextDir: MutableGitFileTreeDirNode = {
        kind: "dir",
        name: segment,
        path: nodePath,
        children: new Map(),
      }
      current.children.set(dirKey, nextDir)
      current = nextDir
    }
  }

  const sortedNodes = toSortedTreeNodes(root)
  return sortedNodes.map((node) => {
    if (node.kind === "file") return node
    return compressDir(node)
  })
}

function collectExpandedDirectoryPaths(
  nodes: GitFileTreeNode[],
  expanded = new Set<string>()
): Set<string> {
  for (const node of nodes) {
    if (node.kind !== "dir") continue
    expanded.add(node.path)
    collectExpandedDirectoryPaths(node.children, expanded)
  }
  return expanded
}

export function GitFileTree({
  files,
  onOpenDiff,
  onOpenFilePreview,
}: {
  files: GitLogFileChange[]
  onOpenDiff: (path: string) => void
  onOpenFilePreview: (path: string) => void
}) {
  const t = useTranslations("Folder.gitLogTab")
  const tCommon = useTranslations("Folder.common")
  const treeNodes = useMemo(() => buildGitFileTree(files), [files])
  const statusByDir = useMemo(
    () =>
      gitDirStatuses(
        files.map((file) => [
          normalizePathSegments(file.path).join("/"),
          file.status,
        ])
      ),
    [files]
  )
  const allDirectoryPaths = useMemo(
    () => collectExpandedDirectoryPaths(treeNodes),
    [treeNodes]
  )
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => new Set()
  )

  const canExpandAll = [...allDirectoryPaths].some(
    (path) => !expandedPaths.has(path)
  )

  const renderNode = (node: GitFileTreeNode): ReactElement => {
    if (node.kind === "dir") {
      return (
        <FileTreeFolder
          key={node.path}
          path={node.path}
          name={node.name}
          title={node.path}
          nameClassName={
            getGitFileDecoration(statusByDir.get(node.path))?.className
          }
        >
          {node.children.map(renderNode)}
        </FileTreeFolder>
      )
    }

    const file = node.change
    const decoration = getGitFileDecoration(file.status)
    return (
      <ContextMenu key={file.path}>
        <ContextMenuTrigger>
          <FileTreeFile
            name={node.name}
            onClick={() => {
              void onOpenDiff(file.path)
            }}
            path={node.path}
            title={
              file.additions > 0 || file.deletions > 0
                ? `${file.path}\n+${file.additions} −${file.deletions}`
                : file.path
            }
            nameClassName={decoration?.className}
            suffix={decoration?.badge}
            suffixClassName={decoration?.className}
            actions={<RowMore tabIndex={-1} />}
          />
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem
            onSelect={() => {
              void onOpenDiff(file.path)
            }}
          >
            {tCommon("viewDiff")}
          </ContextMenuItem>
          <ContextMenuItem
            onSelect={() => {
              void onOpenFilePreview(file.path)
            }}
          >
            {tCommon("openFile")}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    )
  }

  return (
    <>
      {allDirectoryPaths.size > 0 ? (
        <SidebarHeaderActions>
          <SidebarHeaderButton
            icon={canExpandAll ? ChevronsUpDown : ChevronsDownUp}
            label={canExpandAll ? t("expandAllFiles") : t("collapseAllFiles")}
            onClick={() =>
              setExpandedPaths(canExpandAll ? allDirectoryPaths : new Set())
            }
          />
        </SidebarHeaderActions>
      ) : null}
      <FileTree
        className="rounded-none border-0 bg-transparent"
        expanded={expandedPaths}
        onExpandedChange={setExpandedPaths}
      >
        {treeNodes.map(renderNode)}
      </FileTree>
    </>
  )
}
