"use client"

import { useSlowBlink } from "@/components/ui/status-dot"
import { cn } from "@/lib/utils"
import { ExpertIcon } from "./expert-avatar"
import { useExpertRuntimeStore } from "./expert-runtime-store"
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

/** 专家图标，`name` 是专家 id。 */
export function MemberAvatar({
  name,
  className,
}: {
  name: string
  className?: string
}) {
  const avatar = useExpertRuntimeStore(
    (state) => state.globalEntries.find((entry) => entry.id === name)?.avatar
  )
  return <ExpertIcon avatar={avatar} className={className} />
}
