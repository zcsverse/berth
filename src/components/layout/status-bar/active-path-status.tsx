"use client"

import {
  memberLabel,
  projectName as nameOfProject,
} from "@/lib/workspace/projects"
import { useMemo, useState, useCallback } from "react"
import { useTranslations } from "next-intl"
import {
  FileCode,
  Folder,
  Terminal as TerminalIcon,
  MessagesSquare,
  Settings,
  GitCommit,
  Check,
  type LucideIcon,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { useWorkspaceLayoutProjection } from "@/hooks/workspace/use-workspace-layout"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { isConversationTab, isTerminalTab } from "@/lib/workspace/primary-tabs"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore } from "@/stores/tab-store"
import { useTerminalRuntimeStore } from "@/stores/terminal-runtime-store"
import { copyTextToClipboard } from "@/lib/utils"
import { isVirtualPreviewPath } from "@/lib/files/file-open-target"
import type { FolderDetail } from "@/lib/types"
import type { WorkspaceLayoutProjection } from "@/lib/workspace/workspace-layout-projection"
import { isTextFileTab } from "@/lib/files/file-workspace-tab"
import { useDiffOverviewStatusStore } from "@/lib/files/diff-overview-status"
import { FileStatusInfo } from "@/components/layout/status-bar/file-status-info"
import { SETTINGS_GLOBAL_TAB_ID } from "@/lib/workspace/settings-tab"

interface LocationPresentation {
  icon: LucideIcon
  projectName: string | null
  subInfo: string
  rawPath: string | null
  relativePath: string | null
  tooltip: string
  kind: "file" | "terminal" | "conversation" | "global" | "project"
}

export function getRelativeOrCleanPath(
  fullPath: string,
  folders: readonly {
    id: number
    path: string
    name: string
    project: FolderDetail["project"]
  }[]
): { projectName: string | null; relativePath: string } {
  if (!fullPath) return { projectName: null, relativePath: "" }

  const sortedFolders = [...folders].sort(
    (a, b) => b.path.length - a.path.length
  )
  const matched = sortedFolders.find(
    (f) =>
      fullPath === f.path ||
      fullPath.startsWith(f.path.endsWith("/") ? f.path : `${f.path}/`)
  )

  if (matched) {
    const projectName = memberLabel(matched)
    if (fullPath === matched.path) {
      return { projectName, relativePath: "" }
    }
    const rel = fullPath.slice(matched.path.length).replace(/^[/\\]+/, "")
    return { projectName, relativePath: rel }
  }

  const clean = fullPath.replace(/^\/home\/[^/]+/, "~")
  return { projectName: null, relativePath: clean }
}

/** 工作区段只投影中间区域：焦点在辅助面板（pane `conversation`）时仍显示中间激活的 tab。 */
function mainAreaTab(projection: WorkspaceLayoutProjection) {
  return projection.activePane === "conversation"
    ? projection.activeTabByPane.files
    : projection.activeWorkspaceTab
}

/**
 * 底部状态栏的当前焦点页面位置与项目信息投影。
 * 舒展展示所属项目与相对路径，点击直接复制绝对路径，简洁快速无多余弹窗。
 */
/** "path" = location only. */
export type ActivePathPart = "all" | "path"

export function ActivePathStatus({ part = "all" }: { part?: ActivePathPart }) {
  const t = useTranslations("Folder.statusBar")
  const activeWorkspaceTab = useWorkspaceLayoutProjection(mainAreaTab)
  const fileTabs = useWorkspaceFileStore((state) => state.fileTabs)
  const primaryTabs = useTabStore((state) => state.tabs)
  const allFolders = useAppWorkspaceStore((state) => state.allFolders)
  const activeFolderId = useAppWorkspaceStore((state) => state.activeFolderId)

  const [copied, setCopied] = useState(false)

  const handleCopy = useCallback(
    async (text: string | null | undefined, e?: React.MouseEvent) => {
      e?.stopPropagation()
      if (!text) return
      const success = await copyTextToClipboard(text)
      if (success) {
        setCopied(true)
        setTimeout(() => setCopied(false), 1200)
      }
    },
    []
  )

  const activeFile =
    activeWorkspaceTab?.kind === "file"
      ? (fileTabs.find((tab) => tab.id === activeWorkspaceTab.id) ?? null)
      : null
  const diffOverviewStatus = useDiffOverviewStatusStore((state) =>
    activeFile?.kind === "diff" ? (state.byTabId[activeFile.id] ?? null) : null
  )
  const activePrimary =
    activeWorkspaceTab?.kind === "primary"
      ? (primaryTabs.find((tab) => tab.id === activeWorkspaceTab.id) ?? null)
      : null
  const terminalId =
    activePrimary && isTerminalTab(activePrimary)
      ? activePrimary.terminalId
      : null
  const runtimeCwd = useTerminalRuntimeStore((state) =>
    terminalId ? (state.sessions[terminalId]?.lastKnownCwd ?? null) : null
  )

  const presentation = useMemo<LocationPresentation | null>(() => {
    // 1. 文件页面
    if (activeFile) {
      // 1.1 差异总览页：左侧放标号（commit 短 hash / 分支 / 工作区），点它直接复制完整 hash
      if (diffOverviewStatus) {
        return {
          icon: GitCommit,
          projectName: null,
          subInfo: diffOverviewStatus.badge,
          rawPath: diffOverviewStatus.copyText,
          relativePath: null,
          tooltip: diffOverviewStatus.copyText ?? diffOverviewStatus.badge,
          kind: "file",
        }
      }
      const filePath = activeFile.path ?? ""
      // 内存预览（README、专家产出）的虚拟路径对用户无意义：显示来源，复制来源
      if (isVirtualPreviewPath(filePath)) {
        const label = activeFile.title ?? t("location.preview")
        return {
          icon: FileCode,
          projectName: null,
          subInfo: label.replace(/^https:\/\//, ""),
          rawPath: null,
          relativePath: null,
          tooltip: label,
          kind: "file",
        }
      }
      const { projectName, relativePath } = getRelativeOrCleanPath(
        filePath,
        allFolders
      )
      const displaySub =
        relativePath ||
        activeFile.title ||
        (filePath ? (filePath.split("/").pop() ?? "") : t("location.file"))
      return {
        icon: FileCode,
        projectName,
        subInfo: displaySub,
        rawPath: filePath,
        relativePath: relativePath || null,
        tooltip: filePath || displaySub,
        kind: "file",
      }
    }

    // 2. Primary 页面
    if (activePrimary) {
      // 2.1 终端页
      if (isTerminalTab(activePrimary)) {
        const rawCwd =
          runtimeCwd ??
          activePrimary.lastKnownCwd ??
          activePrimary.initialCwd ??
          activePrimary.detachedFolderPath ??
          ""
        const folder = activePrimary.folderId
          ? (allFolders.find((f) => f.id === activePrimary.folderId) ?? null)
          : null
        const { projectName: matchedProject, relativePath } =
          getRelativeOrCleanPath(rawCwd, allFolders)
        const projectName = folder ? nameOfProject(folder) : matchedProject
        const termTitle = activePrimary.title?.trim()

        let subInfo = ""
        if (relativePath) {
          subInfo =
            termTitle && termTitle !== relativePath
              ? `${relativePath} · ${termTitle}`
              : relativePath
        } else {
          subInfo = termTitle || t("location.terminal")
        }

        return {
          icon: TerminalIcon,
          projectName,
          subInfo,
          rawPath: rawCwd,
          relativePath: relativePath || null,
          tooltip: rawCwd || subInfo,
          kind: "terminal",
        }
      }

      // 2.2 会话页
      if (isConversationTab(activePrimary)) {
        const folder =
          allFolders.find((f) => f.id === activePrimary.folderId) ?? null
        const projectName = folder
          ? nameOfProject(folder)
          : activePrimary.isChat
            ? null
            : t("location.chat")
        const sessionTitle =
          activePrimary.title?.trim() || t("location.session")

        return {
          icon: MessagesSquare,
          projectName,
          subInfo: sessionTitle,
          rawPath: folder?.path ?? null,
          relativePath: null,
          tooltip: folder ? `${folder.path} - ${sessionTitle}` : sessionTitle,
          kind: "conversation",
        }
      }
    }

    // 3. 全局页面（目前只有设置）
    if (activeWorkspaceTab?.kind === "global") {
      const label =
        activeWorkspaceTab.id === SETTINGS_GLOBAL_TAB_ID
          ? t("location.settings")
          : activeWorkspaceTab.id
      return {
        icon: Settings,
        projectName: null,
        subInfo: label,
        rawPath: null,
        relativePath: null,
        tooltip: label,
        kind: "global",
      }
    }

    // 4. Fallback: 当前激活的项目
    if (activeFolderId != null) {
      const activeFolder = allFolders.find((f) => f.id === activeFolderId)
      if (activeFolder) {
        return {
          icon: Folder,
          projectName: nameOfProject(activeFolder),
          subInfo: "",
          rawPath: activeFolder.path,
          relativePath: null,
          tooltip: activeFolder.path,
          kind: "project",
        }
      }
    }

    return null
  }, [
    activeFile,
    activeFolderId,
    activePrimary,
    activeWorkspaceTab,
    allFolders,
    diffOverviewStatus,
    runtimeCwd,
    t,
  ])

  if (!presentation) return null

  const { icon: Icon, projectName, subInfo, rawPath, tooltip } = presentation

  return (
    <div
      className={cn(
        "flex h-full min-w-0 max-w-full items-center gap-1 text-xs select-none text-muted-foreground"
      )}
      title={tooltip}
      data-testid="active-location-status"
    >
      {projectName && part === "all" ? (
        <span className="min-w-0 truncate px-1.5 font-medium text-foreground/90">
          {projectName}
        </span>
      ) : null}

      {/* 2. Separator */}
      {part === "all" && projectName && subInfo ? (
        <span className="shrink-0 text-muted-foreground/40 mx-0.5 font-mono text-[11px]">
          /
        </span>
      ) : null}

      {/* 3. SubInfo / Active Path Item - Click to directly copy item absolute path */}
      {subInfo ? (
        <button
          type="button"
          onClick={(e) => handleCopy(rawPath || tooltip, e)}
          className="group flex min-w-0 shrink items-center gap-1.5 rounded px-1.5 py-0.5 text-xs text-foreground/80 hover:bg-muted/80 hover:text-foreground transition-colors cursor-pointer overflow-hidden font-mono text-[11px]"
          title={
            rawPath || tooltip
              ? t("copyAbsolutePathHint", { path: rawPath || tooltip })
              : tooltip
          }
        >
          {copied ? (
            <Check className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
          ) : (
            <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground group-hover:text-primary transition-colors" />
          )}
          <span className="truncate text-foreground/80 group-hover:text-foreground">
            {subInfo}
          </span>
        </button>
      ) : null}
      {activeFile && isTextFileTab(activeFile) ? (
        <div className="ml-auto pl-2">
          <FileStatusInfo tab={activeFile} />
        </div>
      ) : null}
      {diffOverviewStatus ? (
        <div
          data-testid="diff-status-info"
          className="ml-auto flex shrink-0 items-center gap-3 pl-2 font-mono text-[11px] text-muted-foreground"
        >
          {diffOverviewStatus.pushed !== null && (
            <span
              className={cn(
                diffOverviewStatus.pushed
                  ? "text-muted-foreground"
                  : "text-amber-600 dark:text-amber-400"
              )}
            >
              {diffOverviewStatus.pushed
                ? t("diff.pushed")
                : t("diff.unpushed")}
            </span>
          )}
          {diffOverviewStatus.author && (
            <span className="max-w-[140px] truncate font-sans">
              {diffOverviewStatus.author}
            </span>
          )}
          {diffOverviewStatus.date && (
            <span className="hidden lg:inline">
              {formatStatusDate(diffOverviewStatus.date)}
            </span>
          )}
          <span>
            {t("diff.fileCount", { count: diffOverviewStatus.fileCount })}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="text-green-600 dark:text-green-400">
              +{diffOverviewStatus.additions}
            </span>
            <span className="text-red-600 dark:text-red-400">
              -{diffOverviewStatus.deletions}
            </span>
          </span>
        </div>
      ) : null}
    </div>
  )
}

function formatStatusDate(raw: string): string {
  const parsed = new Date(raw)
  if (Number.isNaN(parsed.getTime())) return raw
  return new Intl.DateTimeFormat(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed)
}
