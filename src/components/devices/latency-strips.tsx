"use client"

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  formatHourMinute,
  latencySlots,
  SLOT_MS,
  type LatencySlot,
} from "@/components/devices/latency-slots"
import type { MonitorHistorySnapshot } from "@/lib/devices"
import { cn } from "@/lib/utils"

const COLOR: Record<LatencySlot["state"], string> = {
  empty: "bg-foreground/8",
  ok: "bg-emerald-500/80",
  slow: "bg-amber-400",
  bad: "bg-destructive",
}

/** 各探测目标近 24 小时的网络：每格半小时，颜色是好坏；指着一格看那半小时的延迟与丢包。 */
export function LatencyStrips({
  monitors,
  at,
}: {
  monitors: MonitorHistorySnapshot[]
  /** 这份记录的取得时刻，最右一格的终点。 */
  at: number
}) {
  const t = useTranslations("Folder.devicesPanel")
  const [hovered, setHovered] = useState<{ id: string; slot: number } | null>(
    null
  )
  const rows = useMemo(
    () =>
      monitors.map((monitor) => ({
        monitor,
        slots: latencySlots(monitor.samples, at),
      })),
    [monitors, at]
  )
  const start = hovered ? rows[0]?.slots[hovered.slot]?.start : undefined
  // 窄时名称与读数在上，色块占满下一行
  const grid =
    "grid grid-cols-[1fr_auto] items-center gap-x-3 @min-[560px]/page:grid-cols-[4rem_1fr_7.5rem]"
  return (
    <div className="mt-2.5 tabular-nums" onMouseLeave={() => setHovered(null)}>
      {rows.map(({ monitor, slots }) => {
        const slot = hovered?.id === monitor.id ? slots[hovered.slot] : null
        const latest = monitor.samples[monitor.samples.length - 1]
        const rtt = slot ? slot.rttMs : latest?.rttMs
        const loss = slot ? slot.lossPercent : monitor.lossPercent
        const empty = slot ? slot.state === "empty" : !latest
        return (
          <div key={monitor.id} className={cn(grid, "py-1.5")}>
            <span
              className="truncate"
              title={`${monitor.host}:${monitor.port}`}
            >
              {monitor.name}
            </span>
            {/* 格子之间的空隙也算在格子里，指针移过去不闪 */}
            <span
              role="img"
              aria-label={monitor.name}
              className="order-last col-span-full mt-1 flex h-6 @min-[560px]/page:order-none @min-[560px]/page:col-span-1 @min-[560px]/page:mt-0"
            >
              {slots.map((item, index) => (
                <span
                  key={index}
                  onMouseEnter={() =>
                    setHovered({ id: monitor.id, slot: index })
                  }
                  className="group min-w-0 flex-1 px-px"
                >
                  <span
                    className={cn(
                      "block h-full rounded-[3px] transition-transform group-hover:scale-y-115 motion-reduce:transition-none",
                      COLOR[item.state]
                    )}
                  />
                </span>
              ))}
            </span>
            <span className="flex items-baseline justify-end gap-2 whitespace-nowrap">
              <span className="font-semibold">
                {empty ? "—" : rtt != null ? `${rtt} ms` : t("probe.timeout")}
              </span>
              {empty ? null : (
                <span
                  className={cn(
                    "text-xs",
                    loss >= 10 ? "text-destructive" : "text-muted-foreground"
                  )}
                >
                  {t("probe.loss")} {Number(loss.toFixed(1))}%
                </span>
              )}
            </span>
          </div>
        )
      })}
      <div className={cn(grid, "text-[11px] text-muted-foreground")}>
        <span className="col-span-full flex justify-between px-px @min-[560px]/page:col-span-1 @min-[560px]/page:col-start-2">
          <span>{t("dayAgo")}</span>
          {start != null ? (
            <span className="font-medium text-foreground">
              {formatHourMinute(start)}–{formatHourMinute(start + SLOT_MS)}
            </span>
          ) : null}
          <span>{t("now")}</span>
        </span>
      </div>
    </div>
  )
}
