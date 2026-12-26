"use client"

import { useTranslations } from "next-intl"
import { GitBranch } from "lucide-react"
import { useTabStore } from "@/contexts/tab-context"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { sessionTitle } from "@/components/sidebar/sidebar-sessions"
import { BusyRing } from "@/components/ui/status-dot"
import { paneFolderId, useAgentPanesWhere } from "@/lib/terminal/agent-panes"
import { isTerminalTab } from "@/lib/workspace/primary-tabs"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

/** 终端标签下的一行：当前终端的完整标题（标签里放不下）、是否在工作；在别的 worktree 时带上分支。没有终端时不占位。 */
export function TerminalContextBar() {
  const t = useTranslations("SidebarSessions")
  const active = useWorkspaceLayoutStore(
    (state) => state.activeTabByPane.conversation
  )
  const tab = useTabStore((state) =>
    state.tabs.find((item) => item.id === active?.id)
  )
  const terminalId = tab && isTerminalTab(tab) ? tab.terminalId : null
  const { activeFolderId } = useActiveFolder()
  // 侧栏收起时也由这里保持清单刷新
  const [row] = useAgentPanesWhere(
    (item) => item.descriptor.terminalId === terminalId
  )
  const branch = useAppWorkspaceStore((state) => {
    if (!row) return null
    const folderId = paneFolderId(row.descriptor, state.allFolders)
    // 当前成员的分支状态栏已经写着
    if (folderId == null || folderId === activeFolderId) return null
    return (
      state.branches.get(folderId) ??
      state.allFolders.find((folder) => folder.id === folderId)?.git_branch ??
      null
    )
  })
  const agentId = row?.descriptor.agentId ?? null
  if (!row) return null

  const title = sessionTitle(tab?.title, row.descriptor)
  return (
    <div
      data-terminal-context
      className="flex h-7 shrink-0 items-center gap-2 border-b border-border/50 bg-card px-3.5 text-[0.6875rem] text-muted-foreground"
    >
      <span
        title={title}
        className="min-w-0 truncate font-medium text-foreground/80"
      >
        {title}
      </span>
      {branch ? (
        <span className="flex min-w-0 items-center gap-1" title={branch}>
          <GitBranch aria-hidden className="size-3 shrink-0 text-success" />
          <span className="truncate">{branch}</span>
        </span>
      ) : null}
      {agentId ? (
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {row.state === "working" ? (
            <BusyRing className="size-3 text-primary" />
          ) : null}
          {t(row.state === "working" ? "working" : "idle")}
        </span>
      ) : null}
    </div>
  )
}
