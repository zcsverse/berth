"use client"

import type { ComponentProps, ReactNode } from "react"
import { ChevronRight, GitBranch, House, Layers, Pin } from "lucide-react"
import { cn } from "@/lib/utils"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  LIST_ROW_ACTIONS,
  LIST_ROW_MAIN,
  LIST_ROW_STATUS,
  listRowClass,
  listRowIndent,
  MiddleTruncate,
  RowMore,
} from "@/components/ui/list-row"
import { AgentIcons } from "./agent-icons"
import { SessionStatus } from "./session-row"
import { sessionsDot, type SidebarSession } from "./sidebar-sessions"

export type SidebarRowIcon = "project" | "main" | "worktree"

/**
 * 项目树的一行：项目行与成员行共用，本机与设备也共用。右侧常驻会话图标（点开终端）与汇总状态，
 * 悬停时状态换成 `actions` 与 ⋯（和右键同一份菜单）。
 */
export function SidebarRow({
  level,
  kind,
  icon,
  name,
  branch,
  title,
  selected,
  strong = false,
  pinned = false,
  expanded,
  sessions,
  note,
  onOpenSession,
  actions,
  menu,
  onSelect,
  disabled,
  className,
  buttonProps,
}: {
  level: 0 | 1
  kind: SidebarRowIcon
  /** 替换默认图标。 */
  icon?: ReactNode
  name: string
  /** 灰色分支名：与名称不同时显示。 */
  branch?: string | null
  title: string
  selected: boolean
  /** 当前成员所在的项目：名称加重。 */
  strong?: boolean
  pinned?: boolean
  /** 能展开的行给出当前状态，前面带箭头；不给就没有箭头。 */
  expanded?: boolean
  sessions: readonly SidebarSession[]
  /** 右侧的灰字：没有会话图标时才写。 */
  note?: string
  onOpenSession: (session: SidebarSession) => void
  actions?: ReactNode
  menu?: ReactNode
  onSelect?: () => void
  disabled?: boolean
  className?: string
  buttonProps?: Partial<ComponentProps<"button">> &
    Record<`data-${string}`, unknown>
}) {
  const label = branch && branch !== name ? `${name} ${branch}` : name
  const row = (
    <div
      onClick={(event) => {
        if (disabled || (event.target as HTMLElement).closest("button")) return
        onSelect?.()
      }}
      className={listRowClass(selected, className)}
    >
      <button
        type="button"
        title={title}
        aria-label={label}
        aria-current={selected ? "location" : undefined}
        aria-expanded={expanded}
        onClick={onSelect}
        disabled={disabled}
        {...buttonProps}
        className={cn(LIST_ROW_MAIN, buttonProps?.className)}
        style={{ paddingLeft: listRowIndent(level, expanded != null) }}
      >
        {expanded != null ? (
          <ChevronRight
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90"
            )}
          />
        ) : null}
        {/* 图标只表示身份：空间图层、主成员房子、worktree 分支 */}
        {icon ??
          (kind === "worktree" ? (
            <GitBranch
              aria-hidden
              className="size-[1rem] shrink-0 text-success"
            />
          ) : kind === "main" ? (
            <House aria-hidden className="size-[1rem] shrink-0 text-primary" />
          ) : (
            <Layers aria-hidden className="size-[1rem] shrink-0 text-primary" />
          ))}
        {pinned ? (
          <Pin aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        ) : null}
        <MiddleTruncate
          text={name}
          className={cn(strong && "font-medium text-sidebar-foreground")}
        />
        {branch && branch !== name ? (
          <MiddleTruncate
            text={branch}
            className="shrink-[99] text-xs font-normal text-sidebar-foreground/70"
          />
        ) : null}
      </button>
      {sessions.length > 0 ? (
        <span className="flex shrink-0 items-center pr-1.5">
          <AgentIcons sessions={sessions} onOpen={onOpenSession} />
        </span>
      ) : note ? (
        <span
          className={cn(
            LIST_ROW_STATUS,
            "text-[0.6875rem] whitespace-nowrap text-muted-foreground"
          )}
        >
          {note}
        </span>
      ) : null}
      <SessionStatus dot={sessionsDot(sessions)} className={LIST_ROW_STATUS} />
      {actions || menu ? (
        <span className={LIST_ROW_ACTIONS}>
          {actions}
          {menu ? <RowMore /> : null}
        </span>
      ) : null}
    </div>
  )
  if (!menu) return row
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent>{menu}</ContextMenuContent>
    </ContextMenu>
  )
}
