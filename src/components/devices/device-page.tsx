"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import {
  Loader2,
  RefreshCw,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { STATUS_DOT, useDeviceErrorText } from "@/components/devices/devices"
import {
  openDevicePage,
  openDeviceTerminal,
  reloadProbeConfigs,
  saveProbeConfig,
  setupDeviceSshKey,
  upgradeDevice,
} from "@/components/devices/device-actions"
import {
  CPU_THRESHOLDS,
  DISK_THRESHOLDS,
  MEM_THRESHOLDS,
  percentOf,
  type MetricThresholds,
} from "@/components/devices/device-health"
import { DeviceOsIcon } from "@/components/devices/device-os-icon"
import {
  MetaForm,
  TargetsForm,
  TrafficForm,
} from "@/components/devices/device-page-forms"
import {
  DeviceIcon,
  useDeviceMetrics,
} from "@/components/devices/device-vitals"
import { mergeHistory } from "@/components/devices/latency-slots"
import { LatencyStrips } from "@/components/devices/latency-strips"
import { MetricChart } from "@/components/devices/metric-chart"
import { MetricRing } from "@/components/devices/metric-ring"
import {
  daysUntilExpiry,
  expiryLevel,
  formatBytes,
  formatPriceTag,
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
  fetchDeviceLogs,
  fetchDeviceProbeHistory,
  fetchDeviceProbeSnapshot,
  installDeviceBerth,
  isMeshTarget,
  notifyDevicesChanged,
  reconnectDevice,
  removeDevice,
  restartDeviceServe,
  useDeviceOverview,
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
import { confirmDialog } from "@/lib/platform"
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

/** 设备页面：上面是所有设备的状态，点一台，下面是它的监控、延迟、信息与 Berth 服务。 */
export function DevicePage() {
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
    <div className="@container/page h-full min-h-0 overflow-y-auto bg-background text-[13px] text-foreground">
      {devices.length > 0 ? (
        <nav className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))] gap-2 border-b border-border px-4 py-3">
          {[null, ...devices].map((item) => (
            <DeviceTile
              key={item?.id ?? 0}
              device={item}
              active={item === device}
            />
          ))}
        </nav>
      ) : null}
      <DeviceDetail key={device?.id ?? 0} device={device} />
    </div>
  )
}

/** 一台设备的当前状态：图标外圈是负载，右侧三个圆盘；连不上时写离线多久或原因。 */
function DeviceTile({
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
  const entry = useDeviceMetricsStore((s) => s.byId[id])
  const status = device ? statusOf(device) : LOCAL_STATE
  const offline = status.state === "offline"
  const metrics = useDeviceMetrics(id, offline)
  const name = device?.name ?? (local?.host || t("local"))
  const problem = offline ? status.message : entry?.error
  return (
    <button
      type="button"
      aria-current={active || undefined}
      onClick={() => openDevicePage(id)}
      className={cn(
        "flex h-[4.5rem] min-w-0 items-center gap-2 rounded-xl px-2.5 text-left ring-1 outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active ? "bg-card ring-primary" : "ring-border hover:bg-card"
      )}
    >
      <DeviceIcon
        deviceId={id}
        os={device ? null : local?.os}
        offline={offline}
      />
      <span className="min-w-0 flex-1">
        <span
          title={name}
          className={cn(
            "block truncate font-semibold",
            offline && "text-muted-foreground"
          )}
        >
          {name}
        </span>
        <span
          title={problem ? errorText(problem) : undefined}
          className="block truncate text-[11px] leading-4 text-muted-foreground tabular-nums"
        >
          {metrics && entry ? (
            <>
              <span className="block">↓ {rate(entry.rxBps)}</span>
              <span className="block">↑ {rate(entry.txBps)}</span>
            </>
          ) : offline ? (
            entry?.lastOkAt ? (
              <RelativeAge at={entry.lastOkAt} mode="lastSeen" />
            ) : (
              t("offline")
            )
          ) : entry?.error ? (
            deviceProblem(entry.error, t, errorText)
          ) : (
            t(status.state)
          )}
        </span>
      </span>
      {metrics?.map((metric) => (
        <span key={metric.id} className="grid shrink-0 justify-items-center">
          <MetricRing {...metric} className="size-9">
            <span className="text-[11px] font-semibold text-foreground tabular-nums">
              {Math.round(metric.percent)}
            </span>
          </MetricRing>
          <span className="text-[10px] leading-4 text-muted-foreground">
            {metric.label}
          </span>
        </span>
      ))}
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

function DeviceDetail({ device }: { device: Device | null }) {
  const id = device?.id ?? 0
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const local = useDeviceSnapshotStore((s) => s.local)
  const statusOf = useDeviceSnapshotStore((s) => s.statusOf)
  const meshController = useDeviceSnapshotStore((s) => s.meshController)
  const entry = useDeviceMetricsStore((s) => s.byId[id])

  const status = device ? statusOf(device) : LOCAL_STATE
  const offline = status.state === "offline"
  const operable = !device || canOperateDevice(device, meshController)
  const stats = entry?.stats ?? null
  const config = (device ? device.probeConfig : local?.probeConfig) ?? null
  const probe = useProbeData(id, offline)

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
        status={status}
        os={stats?.os ?? (device ? null : local?.os)}
        lastOkAt={entry?.lastOkAt ?? null}
        operable={operable}
      />
      <div className="grid gap-3 px-4 pt-3 pb-6">
        {entry?.error && !stats ? (
          <div role="alert" className="text-xs text-destructive">
            {deviceProblem(entry.error, t, errorText)}
          </div>
        ) : null}
        {entry && stats ? <Charts entry={entry} stats={stats} /> : null}
        <LatencyCard
          monitors={probe.monitors}
          at={probe.at}
          config={config}
          onSave={operable ? save : undefined}
        />
        <div className="grid gap-3 @min-[640px]/page:grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]">
          {stats && stats.disks.length > 0 ? (
            <DisksCard disks={stats.disks} />
          ) : null}
          <TrafficCard
            traffic={probe.traffic}
            config={config}
            onSave={operable ? save : undefined}
          />
        </div>
        <InfoCard
          device={device}
          stats={stats}
          system={
            device ? "" : [local?.os, local?.arch].filter(Boolean).join(" · ")
          }
          config={config}
          onSave={operable ? save : undefined}
        />
        {device && operable ? (
          <ServiceCard device={device} addrs={stats?.addrs ?? []} />
        ) : null}
      </div>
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
  status,
  os,
  lastOkAt,
  operable,
}: {
  device: Device | null
  status: DeviceState
  os?: string | null
  lastOkAt: number | null
  operable: boolean
}) {
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const local = useDeviceSnapshotStore((s) => s.local)
  const recheck = useDeviceSnapshotStore((s) => s.recheck)
  const rtt = useDeviceSnapshotStore((s) => (device ? s.rtt[device.id] : null))
  const fail = (error: unknown) => toast.error(errorText(toErrorMessage(error)))

  const details: ReactNode[] =
    status.state === "offline"
      ? [
          lastOkAt ? <RelativeAge at={lastOkAt} mode="lastSeen" /> : null,
          errorText(status.message),
        ]
      : [
          rtt != null ? `${Math.round(rtt)} ms` : null,
          status.meshPath
            ? t(status.meshPath === "direct" ? "meshDirect" : "meshRelay")
            : status.transport?.toUpperCase(),
          operable ? null : t("readOnly"),
        ]

  return (
    <header className="flex flex-wrap items-center gap-2.5 border-b border-border px-4 py-3">
      <span
        className={cn(
          "grid size-9 shrink-0 place-items-center rounded-full bg-foreground/8",
          status.state === "offline" && "opacity-60 grayscale"
        )}
      >
        <DeviceOsIcon os={os} className="size-5" />
      </span>
      <div className="min-w-32 flex-1">
        <h2 className="truncate text-base font-semibold">
          {device?.name ?? (local?.host || t("local"))}
        </h2>
        <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground tabular-nums">
          <span
            aria-hidden
            className={cn("size-[7px] rounded-full", STATUS_DOT[status.state])}
          />
          <span>{t(status.state)}</span>
          {details.map((item, index) =>
            item ? <span key={index}>· {item}</span> : null
          )}
        </div>
      </div>
      {operable && status.state !== "offline" ? (
        <Button
          size="sm"
          onClick={() => void openDeviceTerminal(device?.id ?? 0).catch(fail)}
        >
          <SquareTerminal aria-hidden />
          {t("terminal")}
        </Button>
      ) : null}
      {device ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            if (device.node) void reconnectDevice(device.id).catch(fail)
            void recheck(device)
            pollDevicesNow(device.id)
          }}
        >
          <RefreshCw aria-hidden />
          {t("reconnect")}
        </Button>
      ) : null}
    </header>
  )
}

const short = (bytes: number) => formatBytes(bytes).replace(".0 ", " ")
const rate = (bytesPerSecond: number) => `${short(bytesPerSecond)}/s`
const wholePercent = (value: number) => `${Math.round(value)}%`

/** 圆盘里写百分比，与空间栏同一样式。 */
function PercentRing(props: {
  percent: number
  thresholds: MetricThresholds
  color: string
  title: string
}) {
  return (
    <MetricRing {...props} className="size-12">
      <span className="text-[13px] font-semibold text-foreground tabular-nums">
        {Math.round(props.percent)}
        <span className="text-[9px] font-medium text-muted-foreground">%</span>
      </span>
    </MetricRing>
  )
}

function Charts({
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
  const memory = percentOf(stats.memory.used, stats.memory.total)
  const now = entry.lastOkAt ?? 0
  return (
    <div className="grid gap-3 @min-[640px]/page:grid-cols-3">
      <MetricChart
        title={t("cols.cpu")}
        detail={tMetrics("cores", { count: stats.cpu.cores })}
        series={series.cpu}
        now={now}
        max={100}
        format={wholePercent}
      >
        <PercentRing
          percent={stats.cpu.percent}
          thresholds={CPU_THRESHOLDS}
          color="text-metric-cpu"
          title={t("cols.cpu")}
        />
      </MetricChart>
      <MetricChart
        title={t("cols.mem")}
        detail={`${short(stats.memory.used)} / ${short(stats.memory.total)}`}
        series={series.mem}
        now={now}
        max={100}
        format={wholePercent}
      >
        <PercentRing
          percent={memory}
          thresholds={MEM_THRESHOLDS}
          color="text-metric-mem"
          title={t("cols.mem")}
        />
      </MetricChart>
      <MetricChart
        title={t("cols.net")}
        series={series.net}
        now={now}
        format={rate}
      >
        <dl className="grid grid-cols-[auto_auto] items-baseline gap-x-2 text-[15px] leading-6 font-semibold tabular-nums">
          <dt className="text-metric-disk">↓</dt>
          <dd>{rate(entry.rxBps)}</dd>
          <dt className="text-primary">↑</dt>
          <dd>{rate(entry.txBps)}</dd>
        </dl>
      </MetricChart>
    </div>
  )
}

function Card({ children }: { children: ReactNode }) {
  return (
    <section className="min-w-0 rounded-xl bg-card px-4 py-3.5 ring-1 ring-border">
      {children}
    </section>
  )
}

function CardTitle({
  title,
  note,
  editing,
  onEdit,
}: {
  title: string
  note?: string | null
  editing?: boolean
  /** 没有就不能编辑。 */
  onEdit?: () => void
}) {
  const t = useTranslations("Folder.devicesPanel")
  return (
    <div className="flex items-baseline gap-2">
      <h3 className="font-semibold">{title}</h3>
      {note ? (
        <span className="text-xs text-muted-foreground">{note}</span>
      ) : null}
      {onEdit ? (
        <button
          type="button"
          onClick={onEdit}
          aria-expanded={editing}
          aria-label={`${t(editing ? "cancel" : "edit")} · ${title}`}
          className="ml-auto rounded text-xs font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t(editing ? "cancel" : "edit")}
        </button>
      ) : null}
    </div>
  )
}

type SaveProbe = (
  patch: Partial<DeviceProbeConfig>,
  toAll?: boolean
) => Promise<void>

/** 原地展开的编辑表单：保存成功才收起。 */
function useEditing(onSave: SaveProbe | undefined) {
  const [editing, setEditing] = useState(false)
  return {
    editing: editing && onSave != null,
    onEdit: onSave ? () => setEditing((open) => !open) : undefined,
    save: async (patch: Partial<DeviceProbeConfig>, toAll?: boolean) => {
      await onSave?.(patch, toAll)
      setEditing(false)
    },
  }
}

interface EditableProps {
  config: DeviceProbeConfig | null
  /** 没有就只能看。 */
  onSave?: SaveProbe
}

function LatencyCard({
  monitors,
  at,
  config,
  onSave,
}: EditableProps & { monitors: MonitorHistorySnapshot[]; at: number }) {
  const t = useTranslations("Folder.devicesPanel")
  const { editing, onEdit, save } = useEditing(onSave)
  if (!onSave && monitors.length === 0) return null
  return (
    <Card>
      <CardTitle
        title={t("latency")}
        note={monitors.length > 0 ? t("last24h") : null}
        editing={editing}
        onEdit={onEdit}
      />
      {monitors.length > 0 ? (
        <LatencyStrips monitors={monitors} at={at} />
      ) : null}
      {editing ? <TargetsForm config={config} onSave={save} /> : null}
    </Card>
  )
}

function DisksCard({ disks }: { disks: DeviceStats["disks"] }) {
  const t = useTranslations("Folder.devicesPanel")
  return (
    <Card>
      <CardTitle title={t("cols.disk")} />
      <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3">
        {disks.map((disk) => (
          <div key={disk.mount} className="flex min-w-0 items-center gap-3">
            <PercentRing
              percent={percentOf(disk.used, disk.total)}
              thresholds={DISK_THRESHOLDS}
              color="text-metric-disk"
              title={disk.mount}
            />
            <div className="min-w-0">
              <div className="truncate font-medium" title={disk.mount}>
                {disk.mount}
              </div>
              <div className="text-xs text-muted-foreground tabular-nums">
                {short(disk.used)} / {short(disk.total)}
              </div>
            </div>
          </div>
        ))}
      </div>
    </Card>
  )
}

function TrafficCard({
  traffic,
  config,
  onSave,
}: EditableProps & { traffic: TrafficCycleSnapshot | null }) {
  const t = useTranslations("Folder.devicesPanel")
  const { editing, onEdit, save } = useEditing(onSave)
  // 上限为 0 是没设置
  const quota = traffic && traffic.limitBytes > 0 ? traffic : null
  if (!quota && !onSave) return null
  return (
    <Card>
      <CardTitle
        title={t("traffic")}
        note={
          quota ? t("probe.resetInDays", { days: quota.daysUntilReset }) : null
        }
        editing={editing}
        onEdit={onEdit}
      />
      {quota ? (
        <div className="mt-3 flex min-w-0 items-center gap-3">
          <PercentRing
            percent={percentOf(quota.usedBytes, quota.limitBytes)}
            thresholds={DISK_THRESHOLDS}
            color="text-metric-cpu"
            title={t("traffic")}
          />
          <div className="min-w-0 tabular-nums">
            <div className="font-medium">
              {short(quota.usedBytes)} / {short(quota.limitBytes)}
            </div>
            <div className="text-xs text-muted-foreground">
              {t("probe.trafficRemaining", {
                remaining: short(quota.remainingBytes),
              })}
            </div>
          </div>
        </div>
      ) : null}
      {editing ? <TrafficForm config={config} onSave={save} /> : null}
    </Card>
  )
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 font-medium break-words">{children}</dd>
    </div>
  )
}

/** 对方的 Berth 版本；没读到不占行。 */
function VersionRow({ deviceId }: { deviceId: number }) {
  const version = useDeviceOverview(deviceId)?.version
  return version ? <InfoRow label="Berth">{version}</InfoRow> : null
}

function InfoCard({
  device,
  stats,
  system,
  config,
  onSave,
}: EditableProps & {
  device: Device | null
  stats: DeviceStats | null
  /** 还没采到资源数据时显示的系统。 */
  system: string
}) {
  const t = useTranslations("Folder.devicesPanel")
  const { editing, onEdit, save } = useEditing(onSave)
  const meta = config?.meta
  const price = formatPriceTag(
    meta?.priceAmount,
    meta?.priceCurrency,
    meta?.pricePeriod,
    {
      month: t("probe.periodMonth"),
      quarter: t("probe.periodQuarter"),
      year: t("probe.periodYear"),
      onetime: t("probe.periodOnetime"),
    }
  )
  const days = daysUntilExpiry(meta?.expiresAt)
  const expiry = expiryLevel(days)
  const os = stats ? `${stats.os} · ${stats.arch}` : system
  return (
    <Card>
      <CardTitle title={t("info")} editing={editing} onEdit={onEdit} />
      <dl className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-x-4 gap-y-3 tabular-nums">
        {os ? <InfoRow label={t("system.os")}>{os}</InfoRow> : null}
        {stats?.load ? (
          <InfoRow label={t("system.load")}>
            {stats.load.map((value) => value.toFixed(2)).join(" · ")}
          </InfoRow>
        ) : null}
        {stats?.uptime ? (
          <InfoRow label={t("system.uptime")}>
            {stats.uptime >= 86_400
              ? t("system.days", { count: Math.floor(stats.uptime / 86_400) })
              : t("system.hours", { count: Math.floor(stats.uptime / 3600) })}
          </InfoRow>
        ) : null}
        {stats && stats.swap.total > 0 ? (
          <InfoRow label={t("swap")}>
            {formatBytes(stats.swap.used)} / {formatBytes(stats.swap.total)}
          </InfoRow>
        ) : null}
        {device?.node ? <VersionRow deviceId={device.id} /> : null}
        {meta?.region ? (
          <InfoRow label={t("probe.region")}>
            {[regionFlag(meta.region), meta.region].filter(Boolean).join(" ")}
          </InfoRow>
        ) : null}
        {price ? <InfoRow label={t("probe.price")}>{price}</InfoRow> : null}
        {days != null ? (
          <InfoRow label={t("probe.expiresAt")}>
            <span
              title={meta?.expiresAt}
              className={cn(
                expiry === "expired" && "text-destructive",
                (expiry === "warning" || expiry === "notice") && "text-warning"
              )}
            >
              {expiry === "expired"
                ? t("probe.expired")
                : t("probe.expiresInDays", { days })}
            </span>
          </InfoRow>
        ) : null}
        {meta?.note ? (
          <InfoRow label={t("probe.note")}>{meta.note}</InfoRow>
        ) : null}
      </dl>
      {editing ? <MetaForm config={config} onSave={save} /> : null}
    </Card>
  )
}

function ServiceRow({
  label,
  value,
  children,
}: {
  label: string
  value?: string
  children?: ReactNode
}) {
  return (
    <div className="flex min-h-10 flex-wrap items-center gap-2 border-t border-border py-1 first:border-t-0">
      <span className="min-w-[7.5rem] flex-1 break-all">
        {label}
        {value ? (
          <span className="ml-2 text-xs text-muted-foreground">{value}</span>
        ) : null}
      </span>
      {children}
    </div>
  )
}

/** 对方的 Berth 服务与这台设备的连接；操作一次只跑一个。 */
function ServiceCard({ device, addrs }: { device: Device; addrs: string[] }) {
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const [busy, setBusy] = useState<string | null>(null)
  const [output, setOutput] = useState<{ op: string; text: string } | null>(
    null
  )
  const mesh = isMeshTarget(device.target)

  const run = async (op: string, work: () => Promise<string | void>) => {
    if (busy) return
    setBusy(op)
    setOutput(null)
    try {
      const text = await work()
      if (text) setOutput({ op, text })
    } catch (error) {
      toast.error(errorText(toErrorMessage(error)))
    } finally {
      setBusy(null)
    }
  }

  const action = (
    op: string,
    label: string,
    work: () => Promise<string | void>,
    icon?: LucideIcon
  ) => {
    const Icon = busy === op ? Loader2 : icon
    return (
      <Button
        size="xs"
        variant="outline"
        disabled={busy !== null}
        onClick={() => void run(op, work)}
      >
        {Icon ? (
          <Icon aria-hidden className={busy === op ? "animate-spin" : ""} />
        ) : null}
        {label}
      </Button>
    )
  }

  return (
    <Card>
      <CardTitle title={t("service")} />
      <div className="mt-1">
        {device.node ? (
          <ServiceRow label="Berth">
            {action("upgrade", t("selfUpdate"), async () => {
              const version = await upgradeDevice(device.id)
              notifyDevicesChanged()
              pollDevicesNow(device.id)
              return version ?? t("upToDate")
            })}
            {output?.op === "logs" ? (
              <Button
                size="xs"
                variant="outline"
                aria-expanded
                onClick={() => setOutput(null)}
              >
                {t("logs")}
              </Button>
            ) : (
              action(
                "logs",
                t("logs"),
                async () => (await fetchDeviceLogs(device.id)).logs
              )
            )}
            {action("restart", t("restartServe"), async () => {
              const result = await restartDeviceServe(device.id)
              pollDevicesNow(device.id)
              return result.output
            })}
          </ServiceRow>
        ) : mesh ? null : (
          <ServiceRow label="Berth">
            {action("install", t("installBerth"), async () => {
              await installDeviceBerth(device.id)
              notifyDevicesChanged()
            })}
          </ServiceRow>
        )}
        {output ? (
          <pre className="mb-2 max-h-64 overflow-auto rounded-lg bg-background p-2.5 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-muted-foreground">
            {output.text}
          </pre>
        ) : null}
        {mesh && addrs.length === 0 ? null : (
          <ServiceRow
            label={t("address")}
            value={mesh ? addrs.slice(0, 2).join(" · ") : device.target}
          >
            {mesh
              ? null
              : action("key", t("setupKey"), () =>
                  setupDeviceSshKey(device.target, device.name)
                )}
          </ServiceRow>
        )}
        <ServiceRow label={t("removeDevice")}>
          <Button
            size="xs"
            variant="destructive"
            disabled={busy !== null}
            onClick={() =>
              void run("remove", async () => {
                if (
                  !(await confirmDialog(
                    t("removeConfirm", { name: device.name })
                  ))
                )
                  return
                await removeDevice(device.id)
                notifyDevicesChanged()
                openDevicePage(0)
              })
            }
          >
            {t("remove")}
          </Button>
        </ServiceRow>
      </div>
    </Card>
  )
}
