"use client"

import { memo } from "react"
import { useTranslations } from "next-intl"
import { StatusDot } from "@/components/ui/status-dot"
import { SessionIcon } from "./session-row"
import type { SidebarSession } from "./sidebar-sessions"

/** 行尾最多显示几个会话，其余折成「+n」。 */
const MAX_ICONS = 4

/**
 * 成员行 / 折叠项目行行尾的会话图标：工作中带慢闪绿点，需关注带黄点；点图标打开它的终端。
 * Agent 排前，普通终端排后（超出上限先折掉终端）。
 */
export const AgentIcons = memo(function AgentIcons({
  sessions,
  onOpen,
}: {
  sessions: readonly SidebarSession[]
  onOpen: (session: SidebarSession) => void
}) {
  const t = useTranslations("SidebarSessions")
  if (sessions.length === 0) return null
  const ordered = [
    ...sessions.filter((session) => session.agentType != null),
    ...sessions.filter((session) => session.agentType == null),
  ]
  const shown = ordered.slice(0, MAX_ICONS)
  return (
    <span className="flex shrink-0 items-center gap-0.5 pl-1">
      {shown.map((session) => {
        const state =
          session.dot === "attention"
            ? t("attention")
            : session.dot === "working"
              ? t("working")
              : null
        const label = state ? `${session.title} · ${state}` : session.title
        return (
          <button
            key={session.id}
            type="button"
            data-agent-session={session.id}
            onClick={(event) => {
              event.stopPropagation()
              onOpen(session)
            }}
            title={
              session.notification ? `${label}\n${session.notification}` : label
            }
            aria-label={label}
            className="relative flex size-5 items-center justify-center rounded hover:bg-accent"
          >
            <SessionIcon
              agentType={session.agentType}
              device={session.device}
              className="size-3.5"
            />
            {session.dot ? (
              <StatusDot kind={session.dot} className="-right-0.5 -top-0.5" />
            ) : null}
          </button>
        )
      })}
      {ordered.length > shown.length ? (
        <span className="text-[0.6875rem] text-muted-foreground tabular-nums">
          +{ordered.length - shown.length}
        </span>
      ) : null}
    </span>
  )
})
