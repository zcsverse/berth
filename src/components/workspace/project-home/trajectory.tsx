"use client"

/**
 * 群成员的 Agent 轨迹：一个会话一条泳道，一个节点 = 一问，柱子 = 这一问里的工具调用（颜色 = 类型）。
 * 点节点就地展开这一问（提问、调用清单、回答开头），不跳走；「打开会话」才去会话页。
 */

import { useEffect, useRef, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import type { ProjectSessionOverviewItem } from "@/lib/types"
import { cn } from "@/lib/utils"
import { useOpenProjectSession } from "@/sessions/project/open-project-session"
import { useProjectMembers } from "./use-home-data"
import {
  useTrajectory,
  type TrajectoryLane,
  type TrajectoryTurn,
} from "./use-trajectory"

const TICK_LIMIT = 40

/** 图例里列出的种类；其余（计划、提问、子 Agent、未声明……）归「其他」 */
const LEGEND = ["read", "edit", "command", "search", "fetch"] as const
/** 按插件声明的种类上色。 */
const KIND_CLASS: Record<string, string> = {
  read: "bg-chart-5",
  edit: "bg-primary",
  command: "bg-chart-2",
  search: "bg-chart-3",
  fetch: "bg-chart-4",
}
const kindClass = (kind: string) => KIND_CLASS[kind] ?? "bg-muted-foreground/50"

export function TrajectoryLegend() {
  const t = useTranslations("ProjectHome.trajectory.kinds")
  return (
    <span className="flex flex-wrap gap-x-2.5 gap-y-0.5">
      {LEGEND.map((kind) => (
        <span key={kind} className="inline-flex items-center gap-1">
          <i className={cn("size-2 rounded-[2px]", kindClass(kind))} />
          {t(kind)}
        </span>
      ))}
    </span>
  )
}

/**
 * 群成员卡片展开时：这位成员今天的会话（`accept` 认下的），没有就不占地方。
 * `folderId` 是主成员；`refreshKey` 变了（成员换状态、群里有新事件）就重读。
 */
export function MemberTrajectory({
  folderId,
  refreshKey,
  accept,
  visible = true,
}: {
  folderId: number
  refreshKey: string
  accept: (item: ProjectSessionOverviewItem) => boolean
  visible?: boolean
}) {
  const family = useProjectMembers({ id: folderId, project: null })
  const lanes = useTrajectory(folderId, family, refreshKey, accept, visible)
  if (lanes.length === 0) return null
  return (
    <div
      data-member-trajectory
      className="@container mb-1 rounded-md border text-[11px] text-muted-foreground"
    >
      <div className="border-b px-3 py-1.5">
        <TrajectoryLegend />
      </div>
      {lanes.map((lane) => (
        <Lane key={lane.key} folderId={folderId} lane={lane} />
      ))}
    </div>
  )
}

function Lane({ folderId, lane }: { folderId: number; lane: TrajectoryLane }) {
  const t = useTranslations("ProjectHome.trajectory")
  const format = useFormatter()
  const openSession = useOpenProjectSession(folderId)
  const [selected, setSelected] = useState<string | null>(null)
  const track = useRef<HTMLDivElement>(null)
  const turns = lane.turns ?? []
  const calls = turns.reduce((sum, turn) => sum + turn.calls.length, 0)
  const lastKey = turns[turns.length - 1]?.key
  const turn = turns.find((item) => item.key === selected) ?? null

  // 最新的一问在最右：有新的一问时滚到底
  useEffect(() => {
    const element = track.current
    if (element) element.scrollLeft = element.scrollWidth
  }, [lastKey])

  return (
    <div
      className={cn(
        "grid border-t first:border-t-0 @2xl:grid-cols-[160px_1fr]",
        !lane.live && "opacity-65"
      )}
    >
      <div className="min-w-0 px-3 pt-2.5 text-xs @2xl:border-r @2xl:pb-2.5">
        <div className="flex items-center gap-1.5 font-semibold">
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full bg-muted-foreground",
              lane.live && "berth-harbor-pulse bg-chart-2"
            )}
          />
          <span className="truncate">{lane.item.agent}</span>
          {lane.item.liveMember && (
            <span className="truncate font-normal text-muted-foreground">
              · {lane.item.liveMember}
            </span>
          )}
        </div>
        <div
          className="truncate text-[11px] text-muted-foreground"
          title={lane.item.title ?? undefined}
        >
          {lane.item.title || lane.item.groupName}
        </div>
        <div className="text-[11px] text-muted-foreground">
          {lane.turns == null
            ? "…"
            : t("count", { turns: turns.length, calls })}
        </div>
      </div>

      <div ref={track} className="min-w-0 overflow-x-auto px-3 py-2.5">
        <div className="flex min-w-max items-end gap-2.5">
          {turns.map((item) => (
            <TurnNode
              key={item.key}
              turn={item}
              selected={item.key === selected}
              running={lane.live && item.key === lastKey && !item.answer}
              time={
                item.startedAt
                  ? format.dateTime(new Date(item.startedAt), {
                      hour: "2-digit",
                      minute: "2-digit",
                    })
                  : ""
              }
              onSelect={() =>
                setSelected((prev) => (prev === item.key ? null : item.key))
              }
            />
          ))}
          {lane.turns != null && turns.length === 0 && (
            <span className="text-xs text-muted-foreground">
              {t("noTurns")}
            </span>
          )}
        </div>
      </div>

      {turn && (
        <div className="border-t border-dashed bg-muted/40 px-3.5 py-2.5 text-xs @2xl:col-span-2">
          <div className="mb-1.5 line-clamp-3 text-sm whitespace-pre-wrap">
            <b className="mr-1">#{turn.index}</b>
            {turn.prompt}
          </div>
          <div className="grid max-h-56 gap-0.5 overflow-y-auto">
            {turn.calls.map((call, index) => (
              <div key={index} className="flex min-w-0 items-center gap-2">
                <i
                  className={cn(
                    "size-1.5 shrink-0 rounded-[2px]",
                    kindClass(call.kind)
                  )}
                />
                <span
                  className="min-w-0 truncate font-mono text-muted-foreground"
                  title={call.title}
                >
                  {call.title}
                </span>
              </div>
            ))}
          </div>
          <div className="mt-2 line-clamp-3 border-l-2 pl-2 whitespace-pre-wrap text-muted-foreground">
            {turn.answer ?? (lane.live ? t("running") : "—")}
          </div>
          {lane.item.sessionId && (
            <button
              type="button"
              onClick={() =>
                void openSession({
                  agent: lane.item.agent,
                  sessionId: lane.item.sessionId!,
                  cwd: lane.item.cwd,
                  title: lane.item.title,
                })
              }
              className="mt-2 rounded-md border bg-card px-2.5 py-0.5 hover:bg-accent"
            >
              {t("open")}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function TurnNode({
  turn,
  selected,
  running,
  time,
  onSelect,
}: {
  turn: TrajectoryTurn
  selected: boolean
  running: boolean
  time: string
  onSelect: () => void
}) {
  const shown = turn.calls.slice(-TICK_LIMIT)
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-expanded={selected}
      title={turn.prompt}
      className={cn(
        "flex max-w-40 flex-col items-start gap-1 rounded-md border border-transparent px-1.5 py-1 text-left hover:bg-accent",
        selected && "border-primary/50 bg-accent"
      )}
    >
      <span className="text-[10px] text-muted-foreground">
        #{turn.index} · {time}
      </span>
      <span className="flex h-4 items-end gap-0.5">
        {turn.calls.length > shown.length && (
          <span className="mr-0.5 text-[9px] text-muted-foreground">
            +{turn.calls.length - shown.length}
          </span>
        )}
        {shown.map((call, index) => (
          <i
            key={index}
            className={cn("h-3 w-1 rounded-[1px]", kindClass(call.kind))}
          />
        ))}
        {running && (
          <i className="berth-harbor-pulse h-3 w-1 rounded-[1px] bg-chart-2" />
        )}
      </span>
      <span
        className={cn(
          "w-full truncate text-[11px] text-muted-foreground",
          running && "text-primary"
        )}
      >
        {turn.prompt || "…"}
      </span>
    </button>
  )
}
