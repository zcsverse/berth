"use client"

import { useState, memo } from "react"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useIsMobile } from "@/hooks/use-mobile"
import { useConversationPaneShown } from "@/hooks/workspace/use-conversation-pane-shown"
import { usePlatform } from "@/hooks/use-platform"
import { useZoomLevel } from "@/hooks/use-appearance"
import {
  hasNativeWindowChrome,
  leftChromeReserve,
  rightChromeReserve,
} from "@/lib/window-chrome"
import { cn } from "@/lib/utils"
import { TabBar } from "@/components/tabs/tab-bar"
import { WorkspacePaneContent } from "@/components/workspace/workspace-pane-content"
import { WorkspacePaneDropArea } from "@/components/workspace/workspace-pane-drop-area"
import { AgentLaunchMenu } from "@/components/layout/sidebar/agent-launch"
import { PanelErrorBoundary } from "@/components/ui/panel-error-boundary"
import {
  AuxPanelToggleButton,
  SidebarToggleButton,
  TAB_BAR_TOGGLE,
  useInlineMobileChrome,
} from "@/components/layout/chrome/folder-title-bar"
import { TerminalContextBar } from "@/components/layout/aux-panel/terminal-context-bar"

export const AuxPanel = memo(function AuxPanel({
  present,
  fillsCenter = false,
}: {
  present?: boolean
  /** 占满中间栏：侧栏收起时本面板的 tab 栏贴着窗口左上角。 */
  fillsCenter?: boolean
} = {}) {
  const isOpen = useAppUiStore((state) => state.auxPanelOpen)
  const terminalsShown = useConversationPaneShown()
  const isMobile = useIsMobile()
  // 手机浏览器没有标题栏：面板铺满顶部，开关在本条 tab 栏两端
  const inlineChrome = useInlineMobileChrome()
  const sidebarOpen = useAppUiStore((state) => state.sidebarOpen)
  const { isMac, isWindows, isLinux } = usePlatform()
  const { zoomLevel } = useZoomLevel()

  const winLinuxControls = hasNativeWindowChrome() && (isWindows || isLinux)
  // 手机没有右上角悬浮按钮（在标题栏或 tab 栏里），不用让位
  const rightReserve = isMobile
    ? 0
    : rightChromeReserve(winLinuxControls, zoomLevel)
  // 给 macOS 红绿灯让位，与中间栏 tab 条同一规则（layout.tsx 的 EdgeReserve）
  const leftReserve =
    fillsCenter && !sidebarOpen
      ? leftChromeReserve(isMac && hasNativeWindowChrome(), zoomLevel)
      : 0

  // Once shown, stay mounted (inert) while closed: unmounting would dispose
  // its terminals and lose their screen, mode and scroll state.
  const shown = present ?? isOpen
  const [mounted, setMounted] = useState(shown)
  if (shown && !mounted) setMounted(true)
  if (!mounted) return null

  return (
    <aside
      className={cn(
        "group/aux-panel flex h-full min-h-0 flex-col overflow-hidden text-sidebar-foreground select-none",
        isMobile ? "bg-sidebar" : "",
        !isOpen && "pointer-events-none"
      )}
      aria-hidden={!isOpen || undefined}
      inert={!isOpen || undefined}
    >
      <div className="flex h-10 shrink-0 items-stretch border-b border-border/50 bg-sidebar ws-transparent-bg">
        {leftReserve > 0 && (
          <div
            data-berth-drag-region
            className="h-full shrink-0 ws-strip-line"
            style={{ width: leftReserve }}
          />
        )}
        <div className="flex min-w-0 flex-1 items-stretch">
          {/* 辅助栏只放终端：条首是全部标签菜单，启动入口跟在最后一个 tab 后面。 */}
          <TabBar
            leadingTabs={(tabListMenu) => (
              <div className="flex shrink-0 items-center gap-0.5 py-1.5 pl-2">
                {inlineChrome && (
                  <SidebarToggleButton className={TAB_BAR_TOGGLE} />
                )}
                {tabListMenu}
              </div>
            )}
            afterTabs={<AgentLaunchMenu />}
            trailing={
              inlineChrome ? (
                <AuxPanelToggleButton className={TAB_BAR_TOGGLE} />
              ) : null
            }
          />
        </div>
        {rightReserve > 0 && (
          <div
            data-berth-drag-region
            className="h-full shrink-0 ws-strip-line"
            style={{ width: rightReserve }}
          />
        )}
      </div>

      {isMobile ? null : <TerminalContextBar />}

      {/* 终端一直挂载：卸载会丢掉屏幕、模式与滚动状态。 */}
      <WorkspacePaneDropArea
        pane="conversation"
        className="min-h-0 flex-1 overflow-hidden"
      >
        <PanelErrorBoundary label="aux-panel">
          <WorkspacePaneContent pane="conversation" hidden={!terminalsShown} />
        </PanelErrorBoundary>
      </WorkspacePaneDropArea>
    </aside>
  )
})
