"use client"

import { lazy, Suspense, useEffect, useState } from "react"
import { cn } from "@/lib/utils"
import { editorDocumentRegistry } from "@/lib/editor/document-registry"
import { useWorkspaceLayoutProjection } from "@/hooks/workspace/use-workspace-layout"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { ConversationDetailPanel } from "@/components/conversations/conversation-detail-panel"
import {
  FileTabActionBar,
  FileWorkspaceHeader,
} from "@/components/files/file-workspace-header"
import { FileWorkspacePanel } from "@/components/files/file-workspace-panel"
import { FileViewerRuntimeProvider } from "@/components/files/file-viewer-runtime"
import { PerfProfiler } from "@/lib/perf/profiler"
import {
  workspaceTabKey,
  type WorkspacePane,
} from "@/lib/workspace/workspace-tab-placement"
import { isRemoteResourceId } from "@/lib/terminal/warm-terminals"
import { useAppUiStore } from "@/stores/app-ui-store"

const LazyProjectHome = lazy(() =>
  import("@/components/workspace/project-home/project-home").then((m) => ({
    default: m.ProjectHome,
  }))
)

const MAX_HOSTS = 3

/**
 * 维护最近显示过的文件宿主列表（队头最新、队尾最旧），超出上限时优先淘汰最旧的本机宿主，
 * 尽量保留远程（`berth-device://`）文件宿主，避免本机切文件把远程编辑器挤掉重拉。
 */
export function nextRecentHostIds(
  prev: readonly string[],
  activeFileTabId: string,
  isRemoteTab: (id: string) => boolean,
  maxHosts: number = MAX_HOSTS
): string[] {
  const merged = [
    activeFileTabId,
    ...prev.filter((id) => id !== activeFileTabId),
  ]
  if (merged.length <= maxHosts) return merged

  let toDrop = merged.length - maxHosts
  const dropped = new Set<string>()
  // 第一轮：从最旧（队尾）往前优先淘汰本机非当前激活宿主。
  for (let i = merged.length - 1; i >= 1 && toDrop > 0; i -= 1) {
    const id = merged[i]
    if (!isRemoteTab(id)) {
      dropped.add(id)
      toDrop -= 1
    }
  }
  // 第二轮：若仍超限（剩余候选均为远程宿主），从最旧往前淘汰远程宿主。
  for (let i = merged.length - 1; i >= 1 && toDrop > 0; i -= 1) {
    const id = merged[i]
    if (!dropped.has(id)) {
      dropped.add(id)
      toDrop -= 1
    }
  }
  return merged.filter((id) => !dropped.has(id))
}

/**
 * Content host for one tab group: shows whatever tab is active in `pane`,
 * whichever collection it comes from, so content follows the tab's placement.
 */
export function WorkspacePaneContent({
  pane,
  hidden = false,
}: {
  pane: WorkspacePane
  /** Another surface (settings, the aux group view) covers this pane. */
  hidden?: boolean
}) {
  const { activeKey, activeFileTabId, paneFileTabIds, otherPaneFileTabIds } =
    useWorkspaceLayoutProjection(({ activeTabByPane, tabsByPane }) => {
      const fileIds = (refs: readonly { kind: string; id: string }[]) =>
        refs
          .filter((tab) => tab.kind === "file")
          .map((tab) => tab.id)
          .join("\n")
      const active = activeTabByPane[pane]
      return {
        activeKey: active ? workspaceTabKey(active) : "",
        activeFileTabId:
          activeTabByPane[pane]?.kind === "file"
            ? activeTabByPane[pane].id
            : null,
        paneFileTabIds: fileIds(tabsByPane[pane]),
        otherPaneFileTabIds: fileIds(
          Object.entries(tabsByPane)
            .filter(([key]) => key !== pane)
            .flatMap(([, refs]) => refs)
        ),
      }
    })
  const storeActiveFileTabId = useWorkspaceFileStore(
    (state) => state.activeFileTabId
  )
  const openFileTabIds = useWorkspaceFileStore((state) =>
    state.fileTabs.map((tab) => tab.id).join("\n")
  )
  // 统一在 pane 宿主层清理已关闭文件的编辑器注册表，避免每个 FileWorkspacePanel 订阅整份 fileTabs。
  useEffect(() => {
    if (pane !== "files") return
    const liveIds = new Set(
      openFileTabIds
        ? openFileTabIds.split("\n").map((id) => `file-tab:${id}`)
        : []
    )
    editorDocumentRegistry.retain(liveIds, "file-tab:")
  }, [openFileTabIds, pane])

  // 最近在本组显示过的文件保持挂载（隐藏）：终端 / 设置临时盖住时不丢状态，
  // 切项目再切回来也不用重建编辑器。
  // 超出 MAX_HOSTS 时优先淘汰最旧的本机宿主、保留远程（berth-device://）宿主。
  const [recentHostIds, setRecentHostIds] = useState<string[]>([])
  if (activeFileTabId && recentHostIds[0] !== activeFileTabId) {
    const tabs = useWorkspaceFileStore.getState().fileTabs
    const isRemoteTab = (id: string) => {
      const tab = tabs.find((item) => item.id === id)
      return Boolean(tab?.path && isRemoteResourceId(tab.path))
    }
    setRecentHostIds(
      nextRecentHostIds(recentHostIds, activeFileTabId, isRemoteTab, MAX_HOSTS)
    )
  }
  const inPane = new Set(paneFileTabIds.split("\n"))
  const inOtherPane = new Set(otherPaneFileTabIds.split("\n"))
  const open = new Set(openFileTabIds.split("\n"))
  // 本组的 tab 照留；别的项目的 tab 只要还开着、且没被当前项目放进另一组（同一文档不挂两份）
  // 按 id 固定顺序渲染：按最近使用排会让 React 搬动编辑器 DOM（丢滚动、重排）
  const hostIds = recentHostIds
    .filter((id) => inPane.has(id) || (!inOtherPane.has(id) && open.has(id)))
    .sort()
  // 项目首页只在中间左栏：没有 tab 时自动显示；叫出后盖在当时的 tab 上，激活 tab 一变就让位
  const homeOver = useAppUiStore((state) => state.projectHomeOver)
  // 只由左栏判断：右栏 / 辅助面板的激活 tab 不同，若也参与会一叫出就被清掉
  useEffect(() => {
    if (pane === "files" && homeOver !== null && homeOver !== activeKey)
      useAppUiStore.setState({ projectHomeOver: null })
  }, [pane, activeKey, homeOver])
  const showHome =
    pane === "files" && !hidden && (activeKey === "" || homeOver === activeKey)
  // 首页是群对话：显示过就一直挂着（隐藏），切去文件再切回来草稿、滚动位置都在。
  const [homeMounted, setHomeMounted] = useState(showHome)
  if (showHome && !homeMounted) setHomeMounted(true)
  const fileVisible = !hidden && !showHome && activeFileTabId !== null
  // Exactly one file panel owns save shortcuts and the document context.
  const fileActive = fileVisible && activeFileTabId === storeActiveFileTabId

  return (
    <div className="relative h-full min-h-0 overflow-hidden">
      {hostIds.map((tabId) => {
        const visible = fileVisible && tabId === activeFileTabId
        return (
          <div
            key={tabId}
            data-reading-tab={tabId}
            className={cn(
              "h-full w-full flex-col",
              visible ? "flex" : "hidden"
            )}
          >
            <FileViewerRuntimeProvider tabId={tabId}>
              {visible && <FileTabActionBar pane={pane} />}
              <FileWorkspaceHeader />
              {/* flex-1, not h-full: with the header above, h-full overflows by the
                header height and the tail slides under the status bar. */}
              <div className="relative min-h-0 flex-1 overflow-hidden">
                <PerfProfiler id={`file-panel-${pane}`}>
                  <FileWorkspacePanel
                    tabId={tabId}
                    visible={visible}
                    active={visible && fileActive}
                  />
                </PerfProfiler>
              </div>
            </FileViewerRuntimeProvider>
          </div>
        )
      })}
      {/* Primary tabs stack here; only the visible one takes pointer events. */}
      <div className="pointer-events-none absolute inset-0">
        <ConversationDetailPanel pane={pane} hidden={hidden} />
      </div>
      {homeMounted && (
        <div
          className={cn("absolute inset-0 z-10", !showHome && "hidden")}
          inert={!showHome || undefined}
        >
          <Suspense fallback={null}>
            <LazyProjectHome visible={showHome} />
          </Suspense>
        </div>
      )}
    </div>
  )
}
