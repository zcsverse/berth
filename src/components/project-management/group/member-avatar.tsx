"use client"

import { AgentIcon } from "@/components/agent-icon"
import { useSlowBlink } from "@/components/ui/status-dot"
import { cn } from "@/lib/utils"
import { ExpertAvatar, isExpertAvatar } from "./expert-avatar"
import { useExpertCatalog } from "./expert-editor"
import type { MemberStatus } from "./group-model"

const MEMBER_DOT: Record<MemberStatus, string> = {
  attention: "bg-amber-500",
  working: "bg-emerald-500 berth-slow-blink",
}

/** 专家状态点；「工作中」用全局慢闪，不用 CSS 无限动画（见 status-dot.tsx）。 */
export function MemberDot({
  status,
  className,
}: {
  status: MemberStatus
  className?: string
}) {
  useSlowBlink(status === "working")
  return (
    <span
      aria-hidden="true"
      className={cn("rounded-full", MEMBER_DOT[status], className)}
    />
  )
}

/** 专家头像：`name` 是专家 id，设了头像就用它，否则用它的 Agent 图标，再没有用首字母。 */
export function MemberAvatar({
  agent,
  name,
  className,
}: {
  agent: string | null
  name: string
  className?: string
}) {
  const expert = useExpertCatalog(
    (state) =>
      state.byDevice[0]?.catalog?.experts.find((entry) => entry.id === name)
        ?.expert
  )
  if (expert && isExpertAvatar(expert.avatar))
    return (
      <span
        data-expert-avatar={name}
        className={cn(
          "flex size-7 shrink-0 items-center justify-center",
          className,
          "rounded-none border-0 bg-transparent [&_svg]:size-full"
        )}
      >
        <ExpertAvatar avatar={expert.avatar} name={expert.name || name} />
      </span>
    )
  return (
    <span
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-secondary/60",
        className
      )}
    >
      {agent ? (
        <AgentIcon agentType={agent} device={0} className="size-4" />
      ) : (
        <span className="text-[11px] font-semibold uppercase text-muted-foreground">
          {name.slice(0, 1)}
        </span>
      )}
    </span>
  )
}
