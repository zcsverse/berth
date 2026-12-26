"use client"

import { memo, useCallback, useState } from "react"
import { Bot } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import { AgentIcon } from "@/components/agent-icon"
import { ColorTerminalIcon } from "@/components/layout/status-bar/status-bar-terminal"
import { agentTypeForTool } from "@/hooks/use-agent-profiles"
import { deviceOf } from "@/lib/transport/device"
import { paneDot, useAgentPaneStore } from "@/lib/terminal/agent-panes"
import { SessionStatus } from "@/components/sidebar/session-row"
import { sessionTitle } from "@/components/sidebar/sidebar-sessions"
import {
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu"
import { isTerminalTab } from "@/lib/workspace/primary-tabs"
import type { TabItem as TabItemData } from "@/contexts/tab-context"
import { terminateTerminalSession } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { copyTextToClipboard } from "@/lib/utils"
import { fetchTerminalHandle } from "@/lib/terminal/terminal-handle"
import { SessionUsagePopover } from "@/components/tabs/session-usage-popover"
import { WorkspaceTabShell } from "@/components/tabs/workspace-tab-shell"
import { LaunchManifestDialog } from "@/components/experts/launch-manifest"
import type { WorkspaceTabRef } from "@/lib/workspace/workspace-tab-placement"

interface TabItemProps {
  tab: TabItemData
  isActive: boolean
  adjacentActive?: "before" | "after"
  folderName: string | null
  folderBranch: string | null
  onSwitch: (ref: WorkspaceTabRef) => void
  onClose: (tabId: string) => void
  onCloseOthers: (tabId: string) => void
  onCloseToRight: (ref: WorkspaceTabRef) => void
  hasTabsToRight?: boolean
  onPin: (tabId: string) => void
  /** Layout ref: drag across tab groups, and the argument of every callback. */
  dragRef: WorkspaceTabRef
  /** Tab-group move offered in the menu: split right, or back to the left group. */
  groupMove?: "files-split" | "files"
  onMoveToGroup: (ref: WorkspaceTabRef, pane: "files-split" | "files") => void
}

/** 终端 / 对话 tab 的标题、图标与状态：tab 栏与「全部标签」列表同一份。 */
export function usePrimaryTabFace(tab: TabItemData) {
  // 标题与侧栏会话行同一来源：终端标题优先（Agent 会把会话主题写进去）
  const label = useAgentPaneStore((state) =>
    isTerminalTab(tab)
      ? sessionTitle(
          tab.title,
          state.rows.find((row) => row.descriptor.terminalId === tab.terminalId)
            ?.descriptor ?? null
        )
      : tab.title
  )
  // 终端 tab 以 termd 实时识别的 Agent 为准：手动启动的也有图标，退出后回到终端
  // 图标；清单还没有这一行（undefined）时才用 tab 记下的 agentType。
  const liveAgentId = useAgentPaneStore((state) =>
    isTerminalTab(tab)
      ? state.rows.find((row) => row.descriptor.terminalId === tab.terminalId)
          ?.descriptor.agentId
      : undefined
  )
  // 与侧栏会话行同一套状态：圆环 = 工作中，蓝点 = 停下还没看。
  const paneStatus = useAgentPaneStore((state) => {
    if (!isTerminalTab(tab)) return null
    const row = state.rows.find(
      (candidate) => candidate.descriptor.terminalId === tab.terminalId
    )
    return row ? paneDot(row, state.seen) : null
  })
  // 终端看它自己的设备（未归属的远程终端也算），对话看它所属项目的设备。
  const device = deviceOf(isTerminalTab(tab) ? tab.terminalId : tab.folderId)
  const resolvedAgentType =
    liveAgentId !== undefined
      ? agentTypeForTool(liveAgentId, device)
      : ("agentType" in tab && tab.agentType) || null

  const icon = resolvedAgentType ? (
    <AgentIcon
      agentType={resolvedAgentType}
      device={device}
      className="size-4 shrink-0"
    />
  ) : isTerminalTab(tab) ? (
    <ColorTerminalIcon className="size-4 shrink-0" size={16} />
  ) : (
    <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden />
  )

  return { label, icon, paneStatus }
}

export const TabItem = memo(function TabItem({
  tab,
  isActive,
  adjacentActive,
  folderName,
  folderBranch,
  onSwitch,
  onClose,
  onCloseOthers,
  onCloseToRight,
  hasTabsToRight = false,
  onPin,
  dragRef,
  groupMove,
  onMoveToGroup,
}: TabItemProps) {
  const t = useTranslations("Folder.tabs")
  const tTerminal = useTranslations("Folder.terminal")
  const [manifestOpen, setManifestOpen] = useState(false)
  const [usageOpen, setUsageOpen] = useState(false)
  // 只有 Agent 还在跑、并且上报了会话的终端才看得了用量
  const hasSession = useAgentPaneStore((state) => {
    if (!isTerminalTab(tab)) return false
    const pane = state.rows.find(
      (row) => row.descriptor.terminalId === tab.terminalId
    )?.descriptor
    return Boolean(pane?.agentId && pane.sessionId)
  })
  const resolvedFolderName =
    folderName ??
    (tab.folderId != null
      ? String(tab.folderId)
      : isTerminalTab(tab)
        ? (tab.detachedFolderLabel ?? tab.initialCwd)
        : "")
  const { label, icon, paneStatus } = usePrimaryTabFace(tab)
  const tooltip = folderBranch
    ? `${resolvedFolderName} · ${folderBranch}  —  ${label}`
    : resolvedFolderName
      ? `${resolvedFolderName}  —  ${label}`
      : label
  const closeAriaLabel = isTerminalTab(tab)
    ? t("closeTerminalTab")
    : t("closeConversationTab")
  const handleClose = useCallback(() => {
    if (isTerminalTab(tab)) {
      void terminateTerminalSession(tab.terminalId).catch((err) => {
        toast.error(toErrorMessage(err) || tTerminal("actionFailed"))
      })
    }
    onClose(tab.id)
  }, [onClose, tab, tTerminal])

  // 复制 `项目:编号`，给 Agent 用 `berth terminal -t` 精准定位这个终端
  const handleCopyHandle = useCallback(async () => {
    if (!isTerminalTab(tab)) return
    try {
      const handle = await fetchTerminalHandle(tab.terminalId)
      if (handle && (await copyTextToClipboard(handle))) {
        toast.success(tTerminal("handleCopied", { handle }))
        return
      }
    } catch (err) {
      toast.error(toErrorMessage(err) || tTerminal("actionFailed"))
      return
    }
    toast.error(tTerminal("actionFailed"))
  }, [tab, tTerminal])

  return (
    <>
      <WorkspaceTabShell
        dragRef={dragRef}
        dataAttributes={{ "data-tab-id": tab.id }}
        active={isActive}
        adjacentActive={adjacentActive}
        status={tab.isPinned ? "pinned" : null}
        trailing={<SessionStatus dot={paneStatus} />}
        icon={icon}
        label={label}
        title={tooltip}
        ariaLabel={label}
        closeLabel={closeAriaLabel}
        onSelect={() => onSwitch(dragRef)}
        onClose={handleClose}
        // Double-click toggles pin: pin = global (visible in every project scope).
        onDoubleClick={() => onPin(tab.id)}
        menu={
          <>
            <ContextMenuItem onSelect={handleClose}>
              {isTerminalTab(tab) ? tTerminal("closeTabDetach") : t("close")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => onCloseOthers(tab.id)}>
              {t("closeOthers")}
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() => onCloseToRight(dragRef)}
              disabled={!hasTabsToRight}
            >
              {t("closeToRight")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            {isTerminalTab(tab) && (
              <ContextMenuItem onSelect={() => void handleCopyHandle()}>
                {tTerminal("copyHandle")}
              </ContextMenuItem>
            )}
            {hasSession && (
              <ContextMenuItem onSelect={() => setUsageOpen(true)}>
                {tTerminal("sessionUsage")}
              </ContextMenuItem>
            )}
            {isTerminalTab(tab) && (
              <ContextMenuItem onSelect={() => setManifestOpen(true)}>
                {tTerminal("launchManifest")}
              </ContextMenuItem>
            )}
            <ContextMenuItem onSelect={() => onPin(tab.id)}>
              {tab.isPinned ? t("unpinGlobal") : t("pinGlobal")}
            </ContextMenuItem>
            {groupMove && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem
                  onSelect={() => onMoveToGroup(dragRef, groupMove)}
                >
                  {groupMove === "files-split"
                    ? t("splitRight")
                    : t("moveToLeftGroup")}
                </ContextMenuItem>
              </>
            )}
          </>
        }
      />
      {usageOpen && isTerminalTab(tab) ? (
        <SessionUsagePopover
          tabId={tab.id}
          terminalId={tab.terminalId}
          onClose={() => setUsageOpen(false)}
        />
      ) : null}
      {manifestOpen && isTerminalTab(tab) ? (
        <LaunchManifestDialog
          terminalId={tab.terminalId}
          onClose={() => setManifestOpen(false)}
        />
      ) : null}
    </>
  )
})
