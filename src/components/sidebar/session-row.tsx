"use client"

import { memo, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { AgentIcon } from "@/components/agent-icon"
import { ColorTerminalIcon } from "@/components/layout/status-bar/status-bar-terminal"
import {
  listRowClass,
  listRowIndent,
  MiddleTruncate,
} from "@/components/ui/list-row"
import { BusyRing } from "@/components/ui/status-dot"
import { useTabStore } from "@/contexts/tab-context"
import type { PaneDot } from "@/lib/terminal/agent-panes"
import { cn } from "@/lib/utils"
import type { SidebarSession } from "./sidebar-sessions"

/** 会话图标：Agent 用它的图标（对方设备的从那台取），普通终端用终端图标。 */
export function SessionIcon({
  agentType,
  device,
  className = "size-3.5 shrink-0",
}: {
  agentType: string | null
  device: number
  className?: string
}) {
  return agentType ? (
    <AgentIcon agentType={agentType} device={device} className={className} />
  ) : (
    <ColorTerminalIcon size={14} className={className} />
  )
}

/** 状态只有两种：工作中的圆环，刚完成或停下、还没看过的蓝点；其余不占位。 */
export function SessionStatus({
  dot,
  text = false,
  className,
}: {
  dot: PaneDot
  /** 圆环 / 蓝点旁带上文字。 */
  text?: boolean
  className?: string
}) {
  const t = useTranslations("SidebarSessions")
  if (!dot) return null
  return (
    <span
      role="img"
      aria-label={t(dot)}
      title={t(dot)}
      data-session-status={dot}
      className={cn("flex shrink-0 items-center gap-1", className)}
    >
      {dot === "working" ? (
        <BusyRing className="size-3 text-primary" />
      ) : (
        <span className="mx-[3px] size-1.5 rounded-full bg-info" />
      )}
      {text ? (
        <span
          aria-hidden
          className={cn(
            "text-[0.6875rem] font-normal",
            dot === "working" ? "text-muted-foreground" : "text-info"
          )}
        >
          {t(dot === "working" ? "working" : "unread")}
        </span>
      ) : null}
    </span>
  )
}

/** 侧栏一个会话一行：图标 + 标题 + 状态。`trailing` 放所属项目或设备标记。 */
export const SessionRow = memo(function SessionRow({
  title,
  notification,
  agentType,
  device,
  dot,
  active,
  level = 0,
  trailing,
  onSelect,
}: {
  title: string
  notification?: string | null
  agentType: string | null
  device: number
  dot: PaneDot
  active: boolean
  /** 缩进层级：挂在项目 / 成员行下时比它深一层。 */
  level?: number
  trailing?: ReactNode
  onSelect: () => void
}) {
  const t = useTranslations("SidebarSessions")
  return (
    <button
      type="button"
      data-agent-session=""
      onClick={onSelect}
      title={notification ? `${title}\n${notification}` : title}
      aria-label={dot ? `${title} · ${t(dot)}` : title}
      aria-current={active ? "true" : undefined}
      className={listRowClass(
        false,
        cn(
          "gap-2 pr-2",
          // 主色底留给选中的目录；当前终端用中性底，两者叠在一起也分得清
          active &&
            "bg-sidebar-foreground/8 font-medium text-sidebar-foreground"
        )
      )}
      style={{ paddingLeft: listRowIndent(level) }}
    >
      <SessionIcon
        agentType={agentType}
        device={device}
        className="size-[1rem] shrink-0"
      />
      <MiddleTruncate text={title} className="flex-1" />
      {trailing ? (
        <span className="min-w-0 max-w-[45%] shrink truncate text-xs font-normal text-sidebar-foreground/70">
          {trailing}
        </span>
      ) : null}
      <SessionStatus dot={dot} text />
    </button>
  )
})

/** 挂在项目 / 成员行下的会话。 */
export function SessionRows({
  sessions,
  level,
  onOpen,
}: {
  sessions: readonly SidebarSession[]
  level: number
  onOpen: (session: SidebarSession) => void
}) {
  const activeTabId = useTabStore((state) => state.activeTabId)
  return sessions.map((session) => (
    <SessionRow
      key={session.id}
      title={session.title}
      notification={session.notification}
      agentType={session.agentType}
      device={session.device}
      dot={session.dot}
      active={session.tabId != null && session.tabId === activeTabId}
      level={level}
      onSelect={() => onOpen(session)}
    />
  ))
}
