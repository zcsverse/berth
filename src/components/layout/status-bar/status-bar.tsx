"use client"

import { memo } from "react"
import { StatusBarTasks } from "@/components/layout/status-bar/status-bar-tasks"
import { StatusBarUpdate } from "@/components/layout/status-bar/status-bar-update"
import { StatusBarUsage } from "@/components/layout/status-bar/status-bar-usage"
import { useStatusBarLaunchStore } from "@/stores/agent-launch-store"
import { useAppUiStore } from "@/stores/app-ui-store"
import { StatusBarDevice } from "@/components/layout/status-bar/status-bar-device"
import { StatusBarAlerts } from "@/components/layout/status-bar/status-bar-alerts"
import { StatusBarContext } from "@/components/layout/status-bar/status-bar-context"
import { StatusBarProject } from "@/components/layout/status-bar/status-bar-project"
import { StatusBarRemoteConnection } from "@/components/layout/status-bar/status-bar-remote-connection"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"

/**
 * 窗口通栏状态栏。左：分支（兼作侧栏下方面板的开关）、未提交文件数、设备与远程连接、
 * 当前文件位置；右：文件信息、更新、后台任务、用量。告警在活动栏底部。
 * 手机上侧栏是抽屉，告警留在这里最左，文件位置与设备交给别处；软键盘弹出时整条让出来。
 */
export const StatusBar = memo(function StatusBar({
  className,
}: {
  className?: string
}) {
  const setUsageStates = useStatusBarLaunchStore((s) => s.setUsageStates)
  const isMobile = useIsMobile()
  // 只用 CSS 藏：用量段卸载会停掉启动栏依赖的用量同步；仅软键盘弹出时让出空间。
  const hidden = useAppUiStore((s) => s.softKeyboardOpen)

  return (
    <div className={cn("relative shrink-0", hidden && "hidden", className)}>
      <div
        data-slot="status-bar"
        className="flex h-[1.75rem] items-center gap-3 overflow-hidden border-t border-border/50 px-2 text-xs text-muted-foreground ws-chrome-border ws-surface-sidebar select-none max-md:h-8"
      >
        <div
          data-status-side="left"
          className="flex h-full min-w-0 shrink-0 items-center gap-1 max-md:flex-1"
        >
          {isMobile ? <StatusBarAlerts className="px-1.5" /> : null}
          <StatusBarProject />
          {isMobile ? null : <StatusBarDevice />}
          <StatusBarRemoteConnection visible={!hidden} />
        </div>
        {/* 占满中间：位置靠左，文件的光标 / 语言信息靠右 */}
        <div className="h-full min-w-0 flex-1 max-md:hidden">
          <StatusBarContext part="path" />
        </div>
        <div
          data-status-side="right"
          className="flex h-full shrink-0 items-center gap-3"
        >
          <StatusBarUpdate />
          <StatusBarTasks />
          <StatusBarUsage
            onStatesChange={setUsageStates}
            className="shrink-0"
          />
        </div>
      </div>
    </div>
  )
})
