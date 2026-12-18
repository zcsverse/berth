"use client"

import { lazy, memo, Suspense, useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabActions, useTabStore } from "@/contexts/tab-context"
import {
  readWorkspaceLayoutProjection,
  useWorkspaceLayoutProjection,
} from "@/hooks/workspace/use-workspace-layout"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { cn } from "@/lib/utils"
import { isTerminalTab } from "@/lib/workspace/primary-tabs"
import { sortFolderTabs, tabsForFolderScope } from "@/lib/workspace/tab-scope"
import { TerminalView } from "@/components/terminal/terminal-view"
import { nextWarmTerminalIds } from "@/lib/terminal/warm-terminals"
import { useTerminalRuntimeStore } from "@/stores/terminal-runtime-store"
import { createAndOpenPrimaryTerminalDetailed } from "@/lib/terminal/create-and-open-primary-terminal"
import { handleTerminalExit } from "@/lib/terminal/terminal-exit-cleanup"
import { removeTerminalRecordIdempotent } from "@/lib/terminal/terminal-record-cleanup"
import { workspaceTabRefEqual } from "@/lib/workspace/workspace-pane-model"
import type {
  WorkspacePane,
  WorkspaceTabRef,
} from "@/lib/workspace/workspace-tab-placement"

const TranscriptReader = lazy(() =>
  import("@/sessions/components/transcript-reader").then((m) => ({
    default: m.TranscriptReader,
  }))
)

/**
 * Renders primary tabs (terminals, conversations). With `pane`, only the tabs
 * placed in that tab group; without it (mobile), every pane's tabs.
 */
export const ConversationDetailPanel = memo(function ConversationDetailPanel({
  pane: hostPane,
  hidden = false,
}: {
  pane?: WorkspacePane
  /** 整个 tab 组被别的视图盖住（辅助面板切到群组、面板收起、设置页）：终端按不可见处理。 */
  hidden?: boolean
} = {}) {
  const tTerminal = useTranslations("Folder.terminal")
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const allTabs = useTabStore((s) => s.tabs)
  const activeTabId = useTabStore((s) => s.activeTabId)
  const activeFolderId = useAppWorkspaceStore((s) => s.activeFolderId)
  // 只订阅与 primary tab 相关的切片，避免切文件 / 拖文件带动所有终端宿主重渲染。
  const { activeWorkspaceTab, panePrimaryIdsKey, visiblePrimaryIdsKey } =
    useWorkspaceLayoutProjection(
      ({ activeWorkspaceTab, activeTabByPane, tabsByPane }) => {
        const visiblePrimaryIds: string[] = []
        for (const tab of Object.values(activeTabByPane)) {
          if (tab?.kind === "primary") visiblePrimaryIds.push(tab.id)
        }
        const panePrimaryIds = hostPane
          ? tabsByPane[hostPane]
              .filter((tab) => tab.kind === "primary")
              .map((tab) => tab.id)
              .join("\n")
          : ""
        return {
          activeWorkspaceTab:
            activeWorkspaceTab?.kind === "primary" ? activeWorkspaceTab : null,
          panePrimaryIdsKey: panePrimaryIds,
          visiblePrimaryIdsKey: visiblePrimaryIds.join("\n"),
        }
      }
    )
  // Moving a tab to another group remounts its view there; terminals repaint
  // from the runtime snapshot, so nothing is lost.
  const tabs = useMemo(() => {
    if (!hostPane) return allTabs
    const allowed = new Set(
      panePrimaryIdsKey ? panePrimaryIdsKey.split("\n") : []
    )
    return allTabs.filter((tab) => allowed.has(tab.id))
  }, [allTabs, hostPane, panePrimaryIdsKey])
  const visibleTabs = useMemo(
    () => sortFolderTabs(tabsForFolderScope(tabs, activeFolderId)),
    [tabs, activeFolderId]
  )
  const selectWorkspaceTab = useWorkspaceLayoutStore(
    (state) => state.selectWorkspaceTab
  )
  const visibleTabIds = useMemo(
    () => new Set(visibleTabs.map((tab) => tab.id)),
    [visibleTabs]
  )
  // Each pane shows only its active tab; primary ones render here.
  const paneVisibleTabIds = useMemo(
    () => new Set(visiblePrimaryIdsKey ? visiblePrimaryIdsKey.split("\n") : []),
    [visiblePrimaryIdsKey]
  )
  const { closeTab } = useTabActions()
  const [warmedTerminalIds, setWarmedTerminalIds] = useState<readonly string[]>(
    []
  )
  const exitedKey = useTerminalRuntimeStore((s) =>
    Object.keys(s.sessions)
      .filter((id) => s.sessions[id]?.status === "exited")
      .join("\n")
  )

  useEffect(() => {
    const liveIds = new Set(tabs.filter(isTerminalTab).map((t) => t.terminalId))
    const shownIds = tabs.flatMap((tab) =>
      isTerminalTab(tab) &&
      (tab.id === activeTabId || paneVisibleTabIds.has(tab.id))
        ? [tab.terminalId]
        : []
    )
    const exitedIds = new Set(exitedKey ? exitedKey.split("\n") : [])
    /* eslint-disable react-hooks/set-state-in-effect */
    setWarmedTerminalIds((prev) =>
      nextWarmTerminalIds(prev, liveIds, shownIds, exitedIds)
    )
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [tabs, activeTabId, paneVisibleTabIds, exitedKey])
  const warmedSet = useMemo(
    () => new Set(warmedTerminalIds),
    [warmedTerminalIds]
  )

  // Tabs of other projects still render (hidden) so warmed terminals stay
  // mounted when the active project has no tab in this pane.
  if (tabs.length === 0) return null

  const tabElements = tabs.map((tab) => {
    const inScope = visibleTabIds.has(tab.id)
    const tabRef: WorkspaceTabRef = {
      kind: "primary",
      id: tab.id,
      type: tab.kind,
    }
    const pane = hostPane ?? readWorkspaceLayoutProjection().paneForTab(tabRef)
    const paneVisible = inScope && paneVisibleTabIds.has(tab.id)
    const active = inScope && workspaceTabRefEqual(activeWorkspaceTab, tabRef)
    const folderPath =
      tab.folderId != null
        ? allFolders.find((f) => f.id === tab.folderId)?.path
        : undefined
    const view = isTerminalTab(tab) ? (
      active || paneVisible || warmedSet.has(tab.terminalId) ? (
        <TerminalView
          terminalId={tab.terminalId}
          isActive={active}
          isVisible={paneVisible && !hidden}
          onProcessExited={(terminalId, exitCode) =>
            handleTerminalExit(
              terminalId,
              exitCode,
              (code) => tTerminal("exitedWithCode", { name: tab.title, code }),
              removeTerminalRecordIdempotent
            )
          }
          onReopen={async () => {
            const cwd = tab.lastKnownCwd || tab.initialCwd || folderPath
            // 独立终端没有项目归属，重开时仍沿用 null，不按当前项目猜归属。
            if (!cwd) return
            const result = await createAndOpenPrimaryTerminalDetailed({
              cwd,
              folderId: tab.folderId,
              title: tab.title,
              shell: tab.shell,
              launchSource: { kind: "shell" },
            })
            if (result.terminalId) closeTab(tab.id)
          }}
        />
      ) : null
    ) : paneVisible && tab.conversationId != null ? (
      // 会话主标签已没有新建入口，只剩旧版保存下来的；与会话文件标签用同一个阅读器（按需加载）
      <Suspense fallback={null}>
        <TranscriptReader conversationId={tab.conversationId} />
      </Suspense>
    ) : null

    const select =
      paneVisible && !active ? () => selectWorkspaceTab(tabRef) : undefined

    return (
      <div
        key={tab.id}
        data-workspace-primary-pane={pane}
        className={cn(
          "absolute inset-0 overflow-hidden",
          paneVisible
            ? "pointer-events-auto opacity-100"
            : "pointer-events-none opacity-0"
        )}
        aria-hidden={!paneVisible}
        inert={!paneVisible || undefined}
        // 点击或键盘 Tab 切入都同步选中（焦点已由原生事件给到里面的元素）
        onPointerDownCapture={select}
        onFocusCapture={select}
      >
        {view}
      </div>
    )
  })

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div className="relative h-full min-h-0">{tabElements}</div>
      </div>
    </div>
  )
})
