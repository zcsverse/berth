"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { RefreshCw, Settings2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { STATUS_DOT, useDeviceErrorText } from "@/components/devices/devices"
import {
  openDevicePage,
  reloadProbeConfigs,
  saveProbeConfig,
} from "@/components/devices/device-actions"
import {
  CPU_THRESHOLDS,
  DISK_THRESHOLDS,
  levelOf,
  MEM_THRESHOLDS,
  percentOf,
  primaryDisk,
  type MetricThresholds,
} from "@/components/devices/device-health"
import { DeviceManageDialog } from "@/components/devices/device-manage-dialog"
import { DeviceOsIcon } from "@/components/devices/device-os-icon"
import {
  DeviceTerminals,
  useDeviceTerminals,
} from "@/components/devices/device-terminals"
import { useDeviceMetrics } from "@/components/devices/device-vitals"
import { mergeHistory } from "@/components/devices/latency-slots"
import { LatencyStrips } from "@/components/devices/latency-strips"
import { MetricCell, MetricChart } from "@/components/devices/metric-chart"
import {
  daysUntilExpiry,
  expiryLevel,
  formatBytes,
  regionFlag,
} from "@/components/devices/probe-format"
import { RelativeAge } from "@/components/devices/relative-age"
import {
  pollDevicesNow,
  useDevicePolling,
} from "@/components/devices/use-device-polling"
import { Button } from "@/components/ui/button"
import { toErrorMessage } from "@/lib/app-error"
import {
  addProbeTargetsToAll,
  canOperateDevice,
  fetchDeviceProbeHistory,
  fetchDeviceProbeSnapshot,
  reconnectDevice,
  useDevicesPanelStore,
  useDeviceSnapshotStore,
  type Device,
  type DeviceProbeConfig,
  type DeviceState,
  type MonitorHistorySnapshot,
  type ProbeHistorySnapshot,
  type TrafficCycleSnapshot,
} from "@/lib/devices"
import { toast } from "@/lib/notify"
import type { DeviceStats } from "@/lib/transport/device"
import { cn } from "@/lib/utils"
import {
  useDeviceMetricsStore,
  type DeviceMetricEntry,
} from "@/stores/device-metrics-store"

const LOCAL_STATE: DeviceState = {
  state: "online",
  message: null,
  keyMissing: false,
}

/** 设备页面：最上面选设备，下面是它的监控，再下面是它的终端。 */
export function DevicePage({ active = true }: { active?: boolean }) {
  const selected = useDevicesPanelStore((s) => s.selected) ?? 0
  const devices = useDeviceSnapshotStore((s) => s.devices)
  const statusOf = useDeviceSnapshotStore((s) => s.statusOf)
  useDevicePolling([
    0,
    ...devices
      .filter((item) => statusOf(item).state !== "offline")
      .map((item) => item.id),
  ])
  // 选中的设备已移除：显示本机
  const device = devices.find((item) => item.id === selected) ?? null
  return (
    <div className="@container/page flex h-full min-h-0 flex-col bg-background text-[13px] text-foreground">
      {devices.length > 0 ? (
        <nav
          className="flex h-10 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border bg-sidebar px-2 [scrollbar-width:none]"
          // 只有竖向滚轮的鼠标也能翻到后面的设备
          onWheel={(event) => {
            event.currentTarget.scrollLeft += event.deltaY
          }}
        >
          {[null, ...devices].map((item) => (
            <DeviceChip
              key={item?.id ?? 0}
              device={item}
              active={item === device}
            />
          ))}
        </nav>
      ) : null}
      <DeviceDetail key={device?.id ?? 0} device={device} active={active} />
    </div>
  )
}

/** 设备条里的一台：状态点与名称；有指标偏高时带上最该看的那一项。 */
function DeviceChip({
  device,
  active,
}: {
  device: Device | null
  active: boolean
}) {
  const id = device?.id ?? 0
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const local = useDeviceSnapshotStore((s) => s.local)
  const statusOf = useDeviceSnapshotStore((s) => s.statusOf)
  const status = device ? statusOf(device) : LOCAL_STATE
  const metrics = useDeviceMetrics(id, status.state === "offline")
  const high = metrics
    ?.map((metric) => ({
      ...metric,
      level: levelOf(metric.percent, metric.thresholds),
    }))
    .filter(({ level }) => level === "critical" || level === "strained")
    .sort((a, b) => b.percent - a.percent)[0]
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (active)
      ref.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
  }, [active])
  return (
    <button
      ref={ref}
      type="button"
      aria-current={active || undefined}
      title={errorText(status.message) || undefined}
      onClick={() => openDevicePage(id)}
      className={cn(
        "flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        active
          ? "bg-accent font-semibold"
          : "text-muted-foreground hover:bg-muted"
      )}
    >
      <span
        aria-hidden
        className={cn("size-[7px] rounded-full", STATUS_DOT[status.state])}
      />
      {device?.name ?? (local?.host || t("local"))}
      <span className="sr-only">{t(status.state)}</span>
      {high ? (
        <span
          className={cn(
            "text-xs tabular-nums",
            high.level === "critical" ? "text-destructive" : "text-warning"
          )}
        >
          {high.label} {Math.round(high.percent)}%
        </span>
      ) : null}
    </button>
  )
}

/** 读不到资源数据的原因。 */
function deviceProblem(
  error: string,
  t: ReturnType<typeof useTranslations<"Folder.devicesPanel">>,
  errorText: (message: string) => string
) {
  if (error === "device.noBerth") return t("noBerth")
  if (error === "device.berthOutdated") return t("outdated")
  return errorText(error)
}

function DeviceDetail({
  device,
  active,
}: {
  device: Device | null
  active: boolean
}) {
  const id = device?.id ?? 0
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const local = useDeviceSnapshotStore((s) => s.local)
  const statusOf = useDeviceSnapshotStore((s) => s.statusOf)
  const meshController = useDeviceSnapshotStore((s) => s.meshController)
  const entry = useDeviceMetricsStore((s) => s.byId[id])
  const maximized = useDevicesPanelStore((s) => s.maximized)
  const terminals = useDeviceTerminals(id)
  const [managing, setManaging] = useState(false)

  const status = device ? statusOf(device) : LOCAL_STATE
  const offline = status.state === "offline"
  const operable = !device || canOperateDevice(device, meshController)
  const stats = (!offline && entry?.stats) || null
  const config = (device ? device.probeConfig : local?.probeConfig) ?? null
  const probe = useProbeData(id, offline)
  const name = device?.name ?? (local?.host || t("local"))
  // 掉线时终端还在（显示断开，恢复后自动重连），只是不能新开
  const canOpen = operable && !offline
  const showTerminals = canOpen || terminals.length > 0
  const { monitors } = probe
  // 上限为 0 是没设置
  const quota =
    probe.traffic && probe.traffic.limitBytes > 0 ? probe.traffic : null

  const save = async (patch: Partial<DeviceProbeConfig>, toAll = false) => {
    await saveProbeConfig(id, patch)
    if (toAll) {
      await addProbeTargetsToAll(patch.monitors ?? [])
      await reloadProbeConfigs()
    }
    probe.refresh()
  }

  return (
    <>
      <Header
        device={device}
        name={name}
        status={status}
        os={
          stats
            ? `${stats.os} · ${stats.arch}`
            : device
              ? null
              : [local?.os, local?.arch].filter(Boolean).join(" · ")
        }
        uptime={stats?.uptime ?? 0}
        config={config}
        lastOkAt={entry?.lastOkAt ?? null}
        operable={operable}
        onManage={operable ? () => setManaging(true) : undefined}
      />
      {offline || (maximized && terminals.length > 0) ? null : (
        <MonitorPane resizable={showTerminals}>
          {entry?.error && !stats ? (
            <div role="alert" className="px-4 py-3 text-xs text-destructive">
              {deviceProblem(entry.error, t, errorText)}
            </div>
          ) : null}
          {entry && stats ? <Vitals entry={entry} stats={stats} /> : null}
          <div
            className={cn(
              "grid empty:hidden",
              monitors.length > 0 &&
                quota &&
                "@min-[640px]/page:grid-cols-[minmax(0,1fr)_16rem]"
            )}
          >
            {monitors.length > 0 ? (
              <section className="min-w-0 border-t border-border px-4 py-3">
                <SectionTitle title={t("latency")} note={t("last24h")} />
                <LatencyStrips monitors={monitors} at={probe.at} />
              </section>
            ) : null}
            {quota ? <Traffic quota={quota} /> : null}
          </div>
        </MonitorPane>
      )}
      {showTerminals ? (
        <DeviceTerminals
          deviceId={id}
          tabs={terminals}
          canOpen={canOpen}
          active={active}
        />
      ) : null}
      {managing && operable ? (
        <DeviceManageDialog
          device={device}
          name={name}
          addrs={stats?.addrs ?? []}
          config={config}
          onSave={save}
          onClose={() => setManaging(false)}
        />
      ) : null}
    </>
  )
}

const MONITOR_MIN = 80
const MONITOR_STEP = 24

/** 监控区：高度跟着内容，最多占六成；下沿可以拖动或用方向键调，拖出来的只是上限，内容少时不留白。 */
function MonitorPane({
  resizable,
  children,
}: {
  /** 下面有终端；没有时监控占满余下的高度。 */
  resizable: boolean
  children: ReactNode
}) {
  const t = useTranslations("Folder.devicesPanel")
  const height = useDevicesPanelStore((s) => s.monitorHeight)
  const ref = useRef<HTMLDivElement>(null)
  if (!resizable)
    return <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
  const resize = (next: number) =>
    useDevicesPanelStore.setState({
      monitorHeight: Math.max(
        MONITOR_MIN,
        Math.min(next, ref.current?.scrollHeight ?? next)
      ),
    })
  return (
    <>
      <div
        ref={ref}
        className="min-h-0 shrink-0 overflow-y-auto"
        style={{
          maxHeight: height == null ? "60%" : `min(${height}px, 80%)`,
        }}
      >
        {children}
      </div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("resizeMonitor")}
        tabIndex={0}
        className="relative z-10 -my-1 h-2 shrink-0 cursor-row-resize touch-none outline-none before:absolute before:inset-x-0 before:top-1/2 before:h-px before:bg-border hover:before:h-[3px] hover:before:bg-primary focus-visible:before:h-[3px] focus-visible:before:bg-primary"
        onPointerDown={(event) => {
          event.preventDefault()
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          const top = ref.current?.getBoundingClientRect().top ?? 0
          resize(event.clientY - top)
        }}
        onDoubleClick={() =>
          useDevicesPanelStore.setState({ monitorHeight: null })
        }
        onKeyDown={(event) => {
          const step = { ArrowUp: -MONITOR_STEP, ArrowDown: MONITOR_STEP }[
            event.key
          ]
          if (!step) return
          event.preventDefault()
          resize((ref.current?.clientHeight ?? 0) + step)
        }}
      />
    </>
  )
}

/**
 * 流量与延迟记录：打开页面时读一次，之后每分钟一次；窗口隐藏时停。延迟记录只有第一次取整天的，
 * 之后只取上次以来的那几小时接上去。上一次还没回来就跳过，慢线路上不排队。
 */
function useProbeData(id: number, offline: boolean) {
  const [traffic, setTraffic] = useState<TrafficCycleSnapshot | null>(null)
  const [history, setHistory] = useState<ProbeHistorySnapshot | null>(null)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((n) => n + 1), [])
  useEffect(() => {
    if (offline) return
    let cancelled = false
    let busy = false
    let latest: ProbeHistorySnapshot | null = null
    let readAt = 0
    const pull = async () => {
      if (document.hidden || busy) return
      busy = true
      const startedAt = Date.now()
      const hours = latest
        ? Math.min(24, Math.floor((startedAt - readAt) / 3_600_000) + 1)
        : 24
      // `at` 为 0 是没取到，留着上一份
      await Promise.allSettled([
        fetchDeviceProbeSnapshot(id).then((next) => {
          if (!cancelled && next.at) setTraffic(next.traffic ?? null)
        }),
        fetchDeviceProbeHistory(id, hours).then((next) => {
          if (cancelled || !next.at) return
          latest = latest ? mergeHistory(latest, next) : next
          readAt = startedAt
          setHistory(latest)
        }),
      ])
      busy = false
    }
    const onVisible = () => void pull()
    onVisible()
    const timer = window.setInterval(onVisible, 60_000)
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [id, offline, revision])
  return {
    traffic,
    at: history?.at ?? 0,
    monitors: history?.monitors ?? NO_MONITORS,
    refresh,
  }
}

const NO_MONITORS: MonitorHistorySnapshot[] = []

function Header({
  device,
  name,
  status,
  os,
  uptime,
  config,
  lastOkAt,
  operable,
  onManage,
}: {
  device: Device | null
  name: string
  status: DeviceState
  os: string | null
  /** 秒；没读到为 0。 */
  uptime: number
  config: DeviceProbeConfig | null
  lastOkAt: number | null
  operable: boolean
  /** 没有就不能管理。 */
  onManage?: () => void
}) {
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const recheck = useDeviceSnapshotStore((s) => s.recheck)
  const rtt = useDeviceSnapshotStore((s) => (device ? s.rtt[device.id] : null))
  const offline = status.state === "offline"
  const days = daysUntilExpiry(config?.meta?.expiresAt)
  const expiry = expiryLevel(days)
  const region = config?.meta?.region

  const details: ReactNode[] = [
    region ? regionFlag(region) || region : null,
    ...(offline
      ? [
          t("offline"),
          lastOkAt ? <RelativeAge at={lastOkAt} mode="lastSeen" /> : null,
          errorText(status.message),
        ]
      : [
          uptime
            ? `${t("system.uptime")} ${
                uptime >= 86_400
                  ? t("system.days", { count: Math.floor(uptime / 86_400) })
                  : t("system.hours", { count: Math.floor(uptime / 3600) })
              }`
            : status.state === "checking"
              ? t("checking")
              : null,
          rtt != null ? `${Math.round(rtt)} ms` : null,
          status.meshPath
            ? t(status.meshPath === "direct" ? "meshDirect" : "meshRelay")
            : status.transport?.toUpperCase(),
          operable ? null : t("readOnly"),
        ]),
    days != null ? (
      <span
        title={config?.meta?.expiresAt}
        className={cn(
          expiry === "expired" && "text-destructive",
          (expiry === "warning" || expiry === "notice") && "text-warning"
        )}
      >
        {t("probe.expiresAt")}{" "}
        {expiry === "expired"
          ? t("probe.expired")
          : t("probe.expiresInDays", { days })}
      </span>
    ) : null,
  ].filter(Boolean)

  return (
    <header className="flex min-h-12 shrink-0 items-center gap-2.5 border-b border-border px-4 py-1.5">
      <h2 className="max-w-[45%] shrink-0 truncate text-base font-semibold">
        {name}
      </h2>
      <span
        className={cn("shrink-0", offline && "opacity-60 grayscale")}
        title={os || undefined}
      >
        <DeviceOsIcon os={os} className="size-6" />
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground tabular-nums">
        {details.map((item, index) => (
          <span key={index}>
            {index > 0 ? "· " : null}
            {item}
          </span>
        ))}
      </div>
      {device && offline ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            if (device.node)
              void reconnectDevice(device.id).catch((error) =>
                toast.error(errorText(toErrorMessage(error)))
              )
            void recheck(device)
            pollDevicesNow(device.id)
          }}
        >
          <RefreshCw aria-hidden />
          {t("reconnect")}
        </Button>
      ) : null}
      {onManage ? (
        <Button
          size="icon-sm"
          variant="ghost"
          title={t("manage")}
          aria-label={t("manage")}
          onClick={onManage}
        >
          <Settings2 aria-hidden />
        </Button>
      ) : null}
    </header>
  )
}

const short = (bytes: number) => formatBytes(bytes).replace(".0 ", " ")
const rate = (bytesPerSecond: number) => `${short(bytesPerSecond)}/s`
const wholePercent = (value: number) => `${Math.round(value)}%`

/** 占用：百分比、数据条与用量；偏高变黄、严重变红。 */
function Usage({
  percent,
  thresholds,
  color,
  note,
  label,
}: {
  percent: number
  thresholds: MetricThresholds
  color: string
  note: string
  /** 一格里有多条时各自的名称，数字随之变小。 */
  label?: string
}) {
  const level = levelOf(percent, thresholds)
  const alert =
    level === "ok"
      ? null
      : level === "critical"
        ? "text-destructive"
        : "text-warning"
  return (
    <div className="min-w-0 tabular-nums">
      <div className="flex items-baseline justify-between gap-2">
        {label ? (
          <span
            title={label}
            className="truncate text-xs text-muted-foreground"
          >
            {label}
          </span>
        ) : null}
        <span
          className={cn(
            "font-semibold",
            label ? "text-xs" : "text-xl leading-7",
            alert
          )}
        >
          {wholePercent(percent)}
        </span>
      </div>
      <div
        aria-hidden
        className="my-1 h-1 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn(
            "h-full rounded-full bg-current transition-[width] duration-500 motion-reduce:transition-none",
            alert ?? color
          )}
          style={{ width: `${Math.min(100, percent)}%` }}
        />
      </div>
      <div className="truncate text-xs text-muted-foreground" title={note}>
        {note}
      </div>
    </div>
  )
}

const pair = (used: number, total: number) => `${short(used)} / ${short(total)}`

function Vitals({
  entry,
  stats,
}: {
  entry: DeviceMetricEntry
  stats: DeviceStats
}) {
  const t = useTranslations("Folder.devicesPanel")
  const tMetrics = useTranslations("Folder.sidebar.devices.metrics")
  const series = useMemo(() => {
    const line = (
      key: "cpu" | "mem" | "rxBps" | "txBps",
      color: string,
      mark?: string
    ) => ({
      color,
      mark,
      points: entry.history.map((p) => ({ at: p.at, value: p[key] })),
    })
    return {
      cpu: [line("cpu", "var(--metric-cpu)")],
      mem: [line("mem", "var(--metric-mem)")],
      net: [
        line("rxBps", "var(--metric-disk)", "↓"),
        line("txBps", "var(--primary)", "↑"),
      ],
    }
  }, [entry.history])
  const now = entry.lastOkAt ?? 0
  const { memory, swap, load } = stats
  // 系统盘排第一，与空间栏显示的是同一块
  const system = primaryDisk(stats.disks)
  const disks = [...stats.disks].sort(
    (a, b) => Number(b === system) - Number(a === system)
  )
  return (
    <div className="grid grid-cols-2 gap-px bg-border @min-[440px]/page:grid-cols-4">
      <MetricChart
        title={t("cols.cpu")}
        series={series.cpu}
        now={now}
        max={100}
        format={wholePercent}
      >
        <Usage
          percent={stats.cpu.percent}
          thresholds={CPU_THRESHOLDS}
          color="text-metric-cpu"
          note={[
            load ? `${t("system.load")} ${load[0].toFixed(2)}` : null,
            tMetrics("cores", { count: stats.cpu.cores }),
          ]
            .filter(Boolean)
            .join(" · ")}
        />
      </MetricChart>
      <MetricChart
        title={t("cols.mem")}
        series={series.mem}
        now={now}
        max={100}
        format={wholePercent}
      >
        <Usage
          percent={percentOf(memory.used, memory.total)}
          thresholds={MEM_THRESHOLDS}
          color="text-metric-mem"
          note={[
            pair(memory.used, memory.total),
            swap.total > 0
              ? `${t("swap")} ${pair(swap.used, swap.total)}`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        />
      </MetricChart>
      <MetricCell title={t("cols.disk")}>
        <div className="grid gap-1.5">
          {disks.map((disk, index) => (
            <Usage
              key={disk.mount}
              label={index > 0 ? disk.mount : undefined}
              percent={percentOf(disk.used, disk.total)}
              thresholds={DISK_THRESHOLDS}
              color="text-metric-disk"
              note={pair(disk.used, disk.total)}
            />
          ))}
        </div>
      </MetricCell>
      <MetricChart
        title={t("cols.net")}
        series={series.net}
        now={now}
        format={rate}
      >
        <dl className="flex flex-wrap gap-x-3 pt-1 text-sm font-semibold whitespace-nowrap tabular-nums">
          <div className="flex gap-1">
            <dt className="text-metric-disk">↓</dt>
            <dd>{rate(entry.rxBps)}</dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-primary">↑</dt>
            <dd>{rate(entry.txBps)}</dd>
          </div>
        </dl>
      </MetricChart>
    </div>
  )
}

function SectionTitle({ title, note }: { title: string; note: string }) {
  return (
    <h3 className="font-semibold">
      {title}
      <span className="ml-2 text-xs font-normal text-muted-foreground">
        {note}
      </span>
    </h3>
  )
}

function Traffic({ quota }: { quota: TrafficCycleSnapshot }) {
  const t = useTranslations("Folder.devicesPanel")
  return (
    <section className="min-w-0 border-t border-border px-4 py-3 @min-[640px]/page:border-l">
      <SectionTitle
        title={t("traffic")}
        note={t("probe.resetInDays", { days: quota.daysUntilReset })}
      />
      <Usage
        percent={percentOf(quota.usedBytes, quota.limitBytes)}
        thresholds={DISK_THRESHOLDS}
        color="text-metric-cpu"
        note={pair(quota.usedBytes, quota.limitBytes)}
      />
    </section>
  )
}
