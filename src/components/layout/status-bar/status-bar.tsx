"use client"

import { memo } from "react"
import { StatusBarTasks } from "@/components/layout/status-bar/status-bar-tasks"
import { StatusBarUpdate } from "@/components/layout/status-bar/status-bar-update"
import { StatusBarUsage } from "@/components/layout/status-bar/status-bar-usage"
import { useStatusBarLaunchStore } from "@/stores/agent-launch-store"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useIsMobile } from "@/hooks/use-mobile"
import { useRemoteLiteMode } from "@/lib/transport"
import { StatusBarAlerts } from "@/components/layout/status-bar/status-bar-alerts"
import { StatusBarContext } from "@/components/layout/status-bar/status-bar-context"
import { StatusBarProject } from "@/components/layout/status-bar/status-bar-project"
import { StatusBarResources } from "@/components/layout/status-bar/status-bar-resources"
import { cn } from "@/lib/utils"

/**
 * 窗口通栏状态栏，各段对齐上方各栏：视图栏下方为告警，侧栏段显示项目与分支（兼作下方面板的开关）、设备，
 * 工作区段显示当前文件位置、本机资源、更新与后台任务，辅助段只读显示 Agent 用量；
 * Agent 启动入口在视图栏，启动表单显示在侧栏。
 * 手机上不随抽屉切换，固定为「告警 | 项目 | 更新与任务 | 用量」，文件位置交给 tab 栏；软键盘弹出时整条让出来。
 */
export const StatusBar = memo(function StatusBar({
  className,
}: {
  className?: string
}) {
  const setUsageStates = useStatusBarLaunchStore((s) => s.setUsageStates)
  // 只用 CSS 藏：用量段卸载会停掉启动栏依赖的用量同步。
  const keyboardOpen = useAppUiStore((s) => s.softKeyboardOpen)
  const isMobile = useIsMobile()
  const remoteLite = useRemoteLiteMode()
  const hidden = keyboardOpen || (isMobile && remoteLite)

  return (
    <div className={cn("relative shrink-0", hidden && "hidden", className)}>
      {/* Segment widths track the sidebar / aux panes via CSS variables the
          shell writes (--status-left / --status-right); a collapsed pane
          falls back to content width so its segment never disappears. */}
      <div
        data-slot="status-bar"
        className="flex h-8 items-stretch border-t border-border ws-chrome-border ws-surface-muted text-xs text-muted-foreground overflow-hidden select-none"
      >
        {/* Under the ActivityBar (same w-12): alerts sit at the junction. */}
        <div
          data-status-segment="alerts"
          className="flex w-12 shrink-0 items-center justify-center border-r max-md:w-10 border-border/50 ws-chrome-border"
        >
          <StatusBarAlerts />
        </div>
        <div
          data-status-segment="project"
          className="flex min-w-0 shrink-0 items-center justify-center overflow-hidden border-r border-border/50 ws-chrome-border px-2 max-md:flex-1 max-md:justify-start max-md:border-r-0"
          style={{ width: "var(--status-left, auto)" }}
        >
          <StatusBarProject />
        </div>
        <div
          data-status-segment="workspace"
          className="flex min-w-0 flex-1 items-center justify-end gap-2 overflow-hidden px-3 max-md:flex-none max-md:px-1"
        >
          <div className="min-w-0 flex-1 overflow-hidden max-md:hidden">
            <StatusBarContext part="path" />
          </div>
          <StatusBarResources />
          <StatusBarUpdate />
          <StatusBarTasks />
        </div>
        <div
          data-status-segment="agents"
          className="flex min-w-0 shrink-0 items-center justify-center overflow-hidden border-l border-border/50 ws-chrome-border px-2 max-md:border-l-0"
          style={{ width: "var(--status-right, auto)" }}
        >
          <StatusBarUsage onStatesChange={setUsageStates} />
        </div>
      </div>
    </div>
  )
})
