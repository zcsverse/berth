"use client"

import type { ReactNode } from "react"
import { useTranslations } from "next-intl"
import { levelOf } from "@/components/devices/device-health"
import {
  DeviceIcon,
  useDeviceMetrics,
} from "@/components/devices/device-vitals"
import { MetricRing } from "@/components/devices/metric-ring"
import { formatBytes } from "@/components/devices/probe-format"
import { LIST_ROW_ACTIONS, LIST_ROW_STATUS } from "@/components/ui/list-row"
import { useDeviceSnapshotStore } from "@/lib/devices"
import { cn } from "@/lib/utils"
import { useDeviceMetricsStore } from "@/stores/device-metrics-store"

/** 收起时标题行右侧的三个小圆盘。 */
function MiniRings({ deviceId }: { deviceId: number }) {
  const metrics = useDeviceMetrics(deviceId, false)
  if (!metrics) return null
  return (
    <span className={cn(LIST_ROW_STATUS, "gap-1.5")}>
      {metrics.map((metric) => (
        <MetricRing
          key={metric.id}
          {...metric}
          strokeWidth={11}
          className="size-5 @min-[234px]/device:size-7"
        >
          <span className="hidden text-[0.625rem] font-semibold text-sidebar-foreground tabular-nums @min-[234px]/device:block">
            {Math.round(metric.percent)}
          </span>
        </MetricRing>
      ))}
    </span>
  )
}

function rate(bytesPerSecond: number) {
  return bytesPerSecond > 0 ? formatBytes(bytesPerSecond) : "0 B"
}

/** 展开时标题行右侧的网速（每秒）。 */
function NetRate({ deviceId }: { deviceId: number }) {
  const t = useTranslations("Folder.sidebar.devices.metrics")
  const up = useDeviceMetricsStore((state) => state.byId[deviceId]?.txBps)
  const down = useDeviceMetricsStore((state) => state.byId[deviceId]?.rxBps)
  if (up == null || down == null) return null
  return (
    <span
      title={t("net")}
      className={cn(
        LIST_ROW_STATUS,
        "flex-col items-end text-[0.6875rem] leading-[0.875rem] whitespace-nowrap text-muted-foreground tabular-nums"
      )}
    >
      {[
        ["↑", up],
        ["↓", down],
      ].map(([arrow, value]) => (
        <span key={arrow}>
          {arrow}
          <span className="inline-block min-w-[3.25rem] text-right text-sidebar-foreground">
            {rate(Number(value))}
          </span>
        </span>
      ))}
    </span>
  )
}

/** 展开时的三个大圆盘：窄时只写名称，宽一点加用量，再宽文字排到右边。 */
function MetricRings({ deviceId }: { deviceId: number }) {
  const metrics = useDeviceMetrics(deviceId, false)
  if (!metrics) return null
  return (
    <div className="grid auto-cols-fr grid-flow-col px-2 pt-0.5 pb-2.5 @min-[334px]/device:flex @min-[334px]/device:justify-between @min-[334px]/device:px-3">
      {metrics.map((metric) => {
        const high = levelOf(metric.percent, metric.thresholds) !== "ok"
        return (
          <div
            key={metric.id}
            className="flex min-w-0 flex-col items-center gap-1 @min-[334px]/device:flex-row @min-[334px]/device:justify-center @min-[334px]/device:gap-1.5"
          >
            <MetricRing
              {...metric}
              className="size-[2.625rem] @min-[234px]/device:size-[3.125rem] @min-[334px]/device:size-[2.625rem]"
            >
              <span className="text-[0.8125rem] font-semibold text-sidebar-foreground tabular-nums">
                {Math.round(metric.percent)}
                <span className="text-[0.5625rem] font-medium text-muted-foreground">
                  %
                </span>
              </span>
            </MetricRing>
            <span className="min-w-0 text-center text-[0.75rem] leading-[0.9375rem] @min-[334px]/device:text-left">
              <span
                className={cn(
                  "block font-medium",
                  high ? "text-warning" : "text-sidebar-foreground"
                )}
              >
                {metric.label}
              </span>
              <span className="hidden text-[0.625rem] whitespace-nowrap text-muted-foreground tabular-nums @min-[234px]/device:block">
                {metric.usage}
              </span>
            </span>
          </div>
        )
      })}
    </div>
  )
}

/**
 * 空间栏里的一台设备：标题行（图标、名字、网速或小圆盘，悬停换成操作）、资源圆盘、它的空间与会话。
 * 点标题收起 / 展开；收起后只剩标题行，圆盘缩到右侧。离线、延迟只在图标颜色与悬停提示里。
 */
export function DeviceCard({
  deviceId,
  os,
  name,
  title,
  offline,
  collapsed,
  onToggle,
  actions,
  transfers,
  children,
}: {
  /** 能读到资源与延迟的设备。 */
  deviceId?: number
  /** 还没采到资源数据时用它认系统。 */
  os?: string | null
  name: string
  title: string
  offline: boolean
  collapsed: boolean
  onToggle: () => void
  actions?: ReactNode
  /** 文件传输进度：收起时也显示。 */
  transfers?: ReactNode
  /** 空间与会话；没有就不占位。 */
  children?: ReactNode
}) {
  const rtt = useDeviceSnapshotStore((state) =>
    deviceId == null || offline ? null : state.rtt[deviceId]
  )
  const live = deviceId != null && !offline
  return (
    <section
      aria-label={name}
      className={cn(
        "@container/device mt-2 overflow-hidden rounded-xl border border-sidebar-border first:mt-1",
        !offline && "bg-card/35"
      )}
    >
      <div
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("button")) return
          onToggle()
        }}
        className="group/row flex h-[3.25rem] cursor-pointer items-center pr-1.5 hover:bg-sidebar-foreground/4"
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!collapsed}
          aria-label={name}
          title={rtt == null ? title : `${title}\n${Math.round(rtt)} ms`}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-xl pr-1.5 pl-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <DeviceIcon deviceId={deviceId} os={os} offline={offline} />
          <span
            className={cn(
              "min-w-0 truncate text-[0.875rem]",
              offline
                ? "font-medium text-muted-foreground"
                : "font-semibold text-sidebar-foreground"
            )}
          >
            {name}
          </span>
        </button>
        {live ? (
          collapsed ? (
            <MiniRings deviceId={deviceId} />
          ) : (
            <NetRate deviceId={deviceId} />
          )
        ) : null}
        {actions ? <span className={LIST_ROW_ACTIONS}>{actions}</span> : null}
      </div>
      {live && !collapsed ? <MetricRings deviceId={deviceId} /> : null}
      {transfers}
      {!collapsed && children ? (
        <div className="border-t border-sidebar-border p-1">{children}</div>
      ) : null}
    </section>
  )
}
