"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowUpCircle,
  Loader2,
  Check,
  ChevronDown,
  ChevronUp,
  CornerLeftUp,
  Download,
  Eye,
  FileText,
  Folder,
  FolderPlus,
  KeyRound,
  LayoutGrid,
  List,
  Network,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { STATUS_DOT, useDeviceErrorText } from "@/components/devices/devices"
import {
  addProjectToDevice,
  listRemoteDirs,
  openDeviceTerminal,
  setupDeviceSshKey,
  upgradeDevice,
} from "@/components/devices/device-actions"
import {
  CPU_THRESHOLDS,
  DISK_THRESHOLDS,
  evaluateDeviceHealth,
  levelBarClass,
  levelDotClass,
  levelOf,
  levelToneClass,
  MEM_THRESHOLDS,
  metricValueToneClass,
  percentOf,
  toRelativeAge,
  type HealthReason,
} from "@/components/devices/device-health"
import {
  createDevicePoller,
  NORMAL_POLL_MS,
  REMOTE_POLL_MS,
  type DevicePollerController,
} from "@/components/devices/device-poller"
import { HealthPips } from "@/components/devices/health-pips"
import { DeviceOsIcon } from "@/components/devices/device-os-icon"
import { DeviceProbeConfigDialog } from "@/components/devices/device-probe-config-dialog"
import { DeviceProbeHistoryChart } from "@/components/devices/device-probe-history-chart"
import {
  DeviceProbeCard,
  MeshPathBadge,
} from "@/components/devices/device-probe-panel"
import { regionFlag } from "@/components/devices/probe-format"
import {
  MetricChart,
  type MetricChartLabels,
} from "@/components/devices/metric-chart"
import {
  addDevice,
  deviceCandidates,
  deviceNode,
  exportDeviceInventory,
  fetchDeviceLogs,
  canOperateDevice,
  isMeshTarget,
  fetchDeviceProbeHistory,
  fetchDeviceProbeSnapshot,
  getDeviceProbeConfig,
  importDeviceInventory,
  installDeviceBerth,
  meshJoin,
  meshLeave,
  meshSync,
  notifyDevicesChanged,
  reconnectDevice,
  removeDevice,
  restartDeviceServe,
  setDeviceProbeConfig,
  useDevicesPanelStore,
  useDeviceSnapshotStore,
  type Device,
  type DeviceInventoryItem,
  type DeviceProbeConfig,
  type NodeOverview,
  type ProbeHistorySnapshot,
  type ProbeMonitorTarget,
  type ProbeSnapshot,
} from "@/lib/devices"
import { confirmDialog } from "@/lib/platform"
import { hubSyncImportLocalAssets } from "@/lib/transport/hub-sync"
import { deviceStats } from "@/lib/transport/device"
import { isRemoteBrowser } from "@/lib/transport/detect"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useDeviceMetricsStore } from "@/stores/device-metrics-store"
import { toast } from "@/lib/notify"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"
import { useMeshPanel } from "./use-mesh-panel"

type DetailTab = "monitor" | "projects"

function fmtBytes(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return "—"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

function fmtRate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "0 B/s"
  return `${fmtBytes(bps)}/s`
}

function fmtUptime(secs: number | null | undefined): string {
  if (secs == null || secs <= 0) return "—"
  const d = Math.floor(secs / 86400)
  const h = Math.floor((secs % 86400) / 3600)
  const m = Math.floor((secs % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

function parentPathOf(current: string): string {
  const trimmed = current.replace(/[\\/]+$/, "")
  if (!trimmed) return "/"
  const sep = trimmed.includes("\\") ? "\\" : "/"
  const idx = trimmed.lastIndexOf(sep)
  if (idx <= 0) return sep
  return trimmed.slice(0, idx)
}

function joinRemotePath(base: string, child: string): string {
  const sep = base.includes("\\") ? "\\" : "/"
  const cleanBase = base.replace(/[\\/]+$/, "")
  return cleanBase ? `${cleanBase}${sep}${child}` : `${sep}${child}`
}

/**
 * 中心区多机群组状态总览 + 单机详情与配置面板（原生 React，支持手机零横滚与远端目录浏览）。
 */
export function DevicesOverviewPage() {
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const local = useDeviceSnapshotStore((s) => s.local)
  const devices = useDeviceSnapshotStore((s) => s.devices)
  const statusOf = useDeviceSnapshotStore((s) => s.statusOf)
  const recheck = useDeviceSnapshotStore((s) => s.recheck)
  const reload = useDeviceSnapshotStore((s) => s.reload)
  const meshController = useDeviceSnapshotStore((s) => s.meshController)
  const localFolders = useAppWorkspaceStore((s) => s.folders)
  const selected = useDevicesPanelStore((s) => s.selected) ?? 0
  const metrics = useDeviceMetricsStore((s) => s.byId)

  // 本机能否操作这台设备（组网里只有管理端能）；不能的设备不显示操作入口
  const canOperate = (id: number) => {
    if (id === 0) return true
    const device = devices.find((item) => item.id === id)
    return device != null && canOperateDevice(device, meshController)
  }
  const openTerminal = (id: number) =>
    openDeviceTerminal(id).catch((error) =>
      toast.error(t("opFailed", { message: toErrorMessage(error) }))
    )

  const [detailTab, setDetailTab] = useState<DetailTab>("monitor")
  const [overviewView, setOverviewView] = useState<"cards" | "table">("cards")
  const [detailExpanded, setDetailExpanded] = useState(false)
  const detailSectionRef = useRef<HTMLDivElement | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [overview, setOverview] = useState<NodeOverview | null>(null)
  const [addingDevice, setAddingDevice] = useState(false)
  const [meshPanelOpen, setMeshPanelOpen] = useState(false)
  const [meshHubUrl, setMeshHubUrl] = useState("")
  const [meshToken, setMeshToken] = useState("")
  const [meshName, setMeshName] = useState("")
  const [meshBusy, setMeshBusy] = useState(false)
  const {
    info: meshInfo,
    error: meshError,
    refresh: refreshMesh,
  } = useMeshPanel(meshPanelOpen, meshBusy)
  const [newName, setNewName] = useState("")
  const [newTarget, setNewTarget] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [needPassword, setNeedPassword] = useState(false)
  const passwordInputRef = useRef<HTMLInputElement | null>(null)
  const [candidates, setCandidates] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [opBusy, setOpBusy] = useState<string | null>(null)
  const [remoteLogs, setRemoteLogs] = useState<{
    deviceId: number
    text: string
  } | null>(null)
  // 「全部升级」逐台的结果
  const [upgradeLog, setUpgradeLog] = useState<string | null>(null)
  const importInputRef = useRef<HTMLInputElement | null>(null)

  // 项目筛选状态
  const [projectQuery, setProjectQuery] = useState("")

  // 远端目录浏览器状态
  const [browsingRemote, setBrowsingRemote] = useState(false)
  const [remoteDirPath, setRemoteDirPath] = useState("")
  const [remotePathInput, setRemotePathInput] = useState("")
  const [remoteSubdirs, setRemoteSubdirs] = useState<string[]>([])
  const [remoteDirLoading, setRemoteDirLoading] = useState(false)

  // 探针配置与快照状态（按设备 id 映射，卡片网格下批量轮询全部设备）
  const [probeConfigOverrides, setProbeConfigOverrides] = useState<
    Record<number, DeviceProbeConfig | null>
  >({})
  const [probeSnapshots, setProbeSnapshots] = useState<
    Record<number, ProbeSnapshot>
  >({})
  const [probeHistory, setProbeHistory] = useState<ProbeHistorySnapshot | null>(
    null
  )
  const [probeDialogDeviceId, setProbeDialogDeviceId] = useState<number | null>(
    null
  )
  const [probeSaving, setProbeSaving] = useState(false)

  const allIds = useMemo(() => [0, ...devices.map((d) => d.id)], [devices])
  const pollerRef = useRef<DevicePollerController | null>(null)

  // 1 秒轻量时钟，驱动读数新鲜度与趋势图右边界（页面隐藏时暂停）
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) setNow(Date.now())
    }
    const timer = window.setInterval(tick, 1000)
    const onVisibility = () => {
      if (!document.hidden) setNow(Date.now())
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [])

  // 每台设备独立车道轮询：本机 3s / 远程弱网 8s，失败指数退避至 60s，窗口隐藏自动暂停
  useEffect(() => {
    const poller = createDevicePoller({
      ids: allIds,
      normalIntervalMs: isRemoteBrowser() ? REMOTE_POLL_MS : NORMAL_POLL_MS,
      fetchOne: (id) => deviceStats(id),
      onSuccess: (id, stats) => {
        const ts = Date.now()
        useDeviceMetricsStore.getState().recordSuccess(id, stats, ts)
        setNow(ts)
      },
      onError: (id, err) => {
        useDeviceMetricsStore.getState().recordError(id, toErrorMessage(err))
      },
    })
    pollerRef.current = poller

    if (document.hidden) {
      poller.setPaused(true)
    }

    const onVisibility = () => {
      poller.setPaused(document.hidden)
    }
    document.addEventListener("visibilitychange", onVisibility)

    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      poller.dispose()
      if (pollerRef.current === poller) pollerRef.current = null
    }
  }, [allIds])

  // 切换选中设备时刷新概览并重置筛选/目录浏览（保留监控/项目 Tab 选择）
  useEffect(() => {
    setProjectQuery("")
    setBrowsingRemote(false)
    if (selected === 0) {
      setOverview(null)
      return
    }
    let cancelled = false
    setOverview(null)
    void deviceNode(selected)
      .then((res) => {
        if (!cancelled) setOverview(res.overview)
      })
      .catch(() => {
        if (!cancelled) setOverview(null)
      })
    return () => {
      cancelled = true
    }
  }, [selected, devices])

  // 卡片网格视图下按 allIds 批量轮询所有设备的探针快照与配置（每 12 秒，窗口隐藏暂停）
  useEffect(() => {
    if (overviewView !== "cards") return
    let cancelled = false
    // 上一次还没回来的设备这轮跳过：弱网下一次要十几秒，定时器照发会越堆越多
    const inFlight = new Set<number>()

    const pullAllSnapshots = () => {
      if (document.hidden) return
      for (const id of allIds) {
        if (inFlight.has(id)) continue
        inFlight.add(id)
        void fetchDeviceProbeSnapshot(id)
          .then((snap) => {
            if (!cancelled) {
              setProbeSnapshots((prev) => ({ ...prev, [id]: snap }))
            }
          })
          .catch(() => {})
          .finally(() => inFlight.delete(id))
      }
    }

    // 首次确保本机探针配置已加载
    void getDeviceProbeConfig(0)
      .then((cfg) => {
        if (!cancelled) {
          setProbeConfigOverrides((prev) =>
            Object.prototype.hasOwnProperty.call(prev, 0)
              ? prev
              : { ...prev, 0: cfg }
          )
        }
      })
      .catch(() => {})

    pullAllSnapshots()
    const timer = window.setInterval(pullAllSnapshots, 12_000)
    const onVisibility = () => {
      if (!document.hidden) pullAllSnapshots()
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [allIds, overviewView])

  // 仅在展开详情且处于监控 Tab 时按需拉取选中设备的 24h 延迟历史（每 60s 刷新，折叠时不轮询）
  useEffect(() => {
    if (!detailExpanded || detailTab !== "monitor") {
      return
    }
    let cancelled = false
    const pullHistory = () => {
      if (document.hidden) return
      void fetchDeviceProbeHistory(selected, 24)
        .then((hist) => {
          if (!cancelled) setProbeHistory(hist)
        })
        .catch(() => {
          if (!cancelled) setProbeHistory(null)
        })
    }
    pullHistory()
    const timer = window.setInterval(pullHistory, 60_000)
    const onVisibility = () => {
      if (!document.hidden) pullHistory()
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [selected, detailExpanded, detailTab])

  useEffect(() => {
    if (!addingDevice) return
    let cancelled = false
    void deviceCandidates()
      .then((list) => {
        if (!cancelled) setCandidates(list)
      })
      .catch(() => {
        if (!cancelled) setCandidates([])
      })
    return () => {
      cancelled = true
    }
  }, [addingDevice])

  const formatAge = useCallback(
    (at: number) => {
      const age = toRelativeAge(now - at)
      switch (age.unit) {
        case "justNow":
          return t("age.justNow")
        case "seconds":
          return t("age.secondsAgo", { count: age.value })
        case "minutes":
          return t("age.minutesAgo", { count: age.value })
        case "hours":
          return t("age.hoursAgo", { hours: age.value, minutes: age.minutes })
        case "days":
          return t("age.daysAgo", { days: age.value, hours: age.hours })
      }
    },
    [now, t]
  )

  const formatReason = useCallback(
    (reason: HealthReason) => {
      const metricName =
        reason.metric === "cpu"
          ? t("cols.cpu")
          : reason.metric === "memory"
            ? t("cols.mem")
            : t("cols.disk")
      return `${metricName} ${reason.value.toFixed(0)}% ≥ ${reason.threshold}%`
    },
    [t]
  )

  const chartLabels = useMemo<MetricChartLabels>(
    () => ({
      avg: t("chart.avg"),
      peak: t("chart.peak"),
      now: t("chart.now"),
      agoSec: (count) => t("chart.agoSec", { count }),
      agoMin: (count) => t("chart.agoMin", { count }),
    }),
    [t]
  )

  const loadRemoteDir = useCallback(
    async (targetPath?: string | null) => {
      setRemoteDirLoading(true)
      try {
        const res = await listRemoteDirs(selected, targetPath)
        setRemoteDirPath(res.path)
        setRemotePathInput(res.path)
        setRemoteSubdirs(res.dirs)
      } catch (error) {
        toast.error(toErrorMessage(error))
      } finally {
        setRemoteDirLoading(false)
      }
    },
    [selected]
  )

  const selectedDevice: Device | null =
    selected === 0 ? null : (devices.find((d) => d.id === selected) ?? null)
  const probeConfigOf = useCallback(
    (id: number): DeviceProbeConfig | null => {
      if (Object.prototype.hasOwnProperty.call(probeConfigOverrides, id)) {
        return probeConfigOverrides[id] ?? null
      }
      if (id === 0) return local?.probeConfig ?? null
      return devices.find((d) => d.id === id)?.probeConfig ?? null
    },
    [probeConfigOverrides, local?.probeConfig, devices]
  )
  const selectedProbeConfig = probeConfigOf(selected)
  const selectedFlag = regionFlag(selectedProbeConfig?.meta?.region)
  const selectedMetric = metrics[selected]
  const selectedState =
    selected === 0
      ? { state: "online" as const, message: null, keyMissing: false }
      : selectedDevice
        ? statusOf(selectedDevice)
        : { state: "offline" as const, message: null, keyMissing: false }
  // 在线状态以统一设备状态机（statusOf）为唯一权威，不因单次监控拉取失败误判整机离线。
  const selectedOffline = selected !== 0 && selectedState.state === "offline"
  const selectedHealth = useMemo(
    () => evaluateDeviceHealth(selectedMetric?.stats, selectedOffline),
    [selectedMetric?.stats, selectedOffline]
  )

  const summary = useMemo(() => {
    let onlineCount = 1
    let alertCount = 0
    for (const d of devices) {
      if (statusOf(d).state === "online") onlineCount += 1
    }
    for (const id of allIds) {
      const isLocal = id === 0
      const dev = isLocal ? null : (devices.find((d) => d.id === id) ?? null)
      const offline =
        !isLocal && (dev ? statusOf(dev).state === "offline" : true)
      const health = evaluateDeviceHealth(metrics[id]?.stats, offline)
      if (health.level === "strained" || health.level === "critical") {
        alertCount += 1
      }
    }
    return { total: allIds.length, onlineCount, alertCount }
  }, [allIds, devices, metrics, statusOf])

  const cpuSeries = useMemo(
    () =>
      (selectedMetric?.history ?? []).map((p) => ({ at: p.at, value: p.cpu })),
    [selectedMetric?.history]
  )
  const memSeries = useMemo(
    () =>
      (selectedMetric?.history ?? []).map((p) => ({ at: p.at, value: p.mem })),
    [selectedMetric?.history]
  )
  const netSeries = useMemo(
    () =>
      (selectedMetric?.history ?? []).map((p) => ({
        at: p.at,
        value: p.rxBps + p.txBps,
      })),
    [selectedMetric?.history]
  )

  const filteredLocalFolders = useMemo(() => {
    const q = projectQuery.trim().toLowerCase()
    if (!q) return localFolders
    return localFolders.filter(
      (f) =>
        f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q)
    )
  }, [localFolders, projectQuery])

  const filteredRemoteProjects = useMemo(() => {
    const list = overview?.projects ?? []
    const q = projectQuery.trim().toLowerCase()
    if (!q) return list
    return list.filter(
      (p) =>
        p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)
    )
  }, [overview, projectQuery])

  const handleMeshJoin = useCallback(async () => {
    const hub = meshHubUrl.trim()
    const tok = meshToken.trim()
    if (!hub || !tok || meshBusy) return
    setMeshBusy(true)
    try {
      await meshJoin(hub, tok, meshName.trim() || undefined)
      setMeshToken("")
      notifyDevicesChanged()
    } catch (error) {
      toast.error(t("opFailed", { message: toErrorMessage(error) }))
    } finally {
      setMeshBusy(false)
    }
  }, [meshHubUrl, meshToken, meshName, meshBusy, t])

  const handleMeshSync = useCallback(async () => {
    if (meshBusy) return
    setMeshBusy(true)
    try {
      await meshSync()
      notifyDevicesChanged()
    } catch (error) {
      toast.error(t("opFailed", { message: toErrorMessage(error) }))
    } finally {
      setMeshBusy(false)
    }
  }, [meshBusy, t])

  const [importSummary, setImportSummary] = useState("")
  const handleMeshImport = async () => {
    if (meshBusy || !meshInfo) return
    setMeshBusy(true)
    setImportSummary("")
    try {
      let report = await hubSyncImportLocalAssets()
      if (report.created > 0) {
        const counts = {
          hub: meshInfo.hubUrl ?? "",
          notes: report.byKind.knowledge?.created ?? 0,
          todos: report.byKind.todo?.created ?? 0,
          size: fmtBytes(report.totalBytes),
        }
        // 未入网时导入本机库
        const confirmed = await confirmDialog(
          meshInfo.joined
            ? t("meshImportConfirm", counts)
            : t("meshImportLocalConfirm", counts)
        )
        if (!confirmed) return
        report = await hubSyncImportLocalAssets(report.preview)
      }
      setImportSummary(
        t("meshImportResult", {
          created: report.created,
          skipped: report.skipped,
          excluded: report.excluded,
        })
      )
    } catch (error) {
      toast.error(t("opFailed", { message: toErrorMessage(error) }))
    } finally {
      setMeshBusy(false)
    }
  }

  const importControls = !isRemoteBrowser() && (
    <>
      {importSummary && (
        <span role="status" className="text-xs text-muted-foreground">
          {importSummary}
        </span>
      )}
      <button
        type="button"
        disabled={meshBusy}
        onClick={() => void handleMeshImport()}
        className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent disabled:opacity-40"
      >
        <Upload className="h-3 w-3" />
        {t("meshImport")}
      </button>
    </>
  )

  const handleMeshLeave = useCallback(async () => {
    if (meshBusy) return
    setMeshBusy(true)
    try {
      const result = await meshLeave()
      if (result.joined) {
        const confirmed = await confirmDialog(
          t("meshLeaveMissing", { count: result.missing })
        )
        if (!confirmed) return
        await meshLeave(true)
      }
      setImportSummary("")
      notifyDevicesChanged()
    } catch (error) {
      toast.error(t("opFailed", { message: toErrorMessage(error) }))
    } finally {
      setMeshBusy(false)
    }
  }, [meshBusy, t])

  const handleAddDevice = useCallback(async () => {
    const trimmedTarget = newTarget.trim()
    const trimmedName = newName.trim() || trimmedTarget
    if (!trimmedTarget || busy) return
    const submittedPassword = needPassword ? newPassword : ""
    setBusy(true)
    try {
      const created = await addDevice(
        trimmedName,
        trimmedTarget,
        submittedPassword || undefined
      )
      notifyDevicesChanged()
      setNewName("")
      setNewTarget("")
      setNewPassword("")
      setNeedPassword(false)
      setAddingDevice(false)
      useDevicesPanelStore.setState({ selected: created.id })
    } catch (error) {
      const raw = toErrorMessage(error)
      setNewPassword("")
      if (raw === "device.authRequired") {
        setNeedPassword(true)
        setTimeout(() => passwordInputRef.current?.focus(), 0)
      } else if (raw === "device.authFailed") {
        setNeedPassword(true)
        toast.error(errorText(raw))
        setTimeout(() => passwordInputRef.current?.focus(), 0)
      } else {
        toast.error(errorText(raw))
      }
    } finally {
      setBusy(false)
    }
  }, [newName, newTarget, newPassword, needPassword, busy, errorText])

  const handleAddLocalProject = useCallback(async () => {
    if (busy) return
    if (isRemoteBrowser()) {
      if (browsingRemote) {
        setBrowsingRemote(false)
      } else {
        setBrowsingRemote(true)
        void loadRemoteDir(null)
      }
      return
    }
    setBusy(true)
    try {
      await addProjectToDevice(0)
    } catch (error) {
      toast.error(toErrorMessage(error))
    } finally {
      setBusy(false)
    }
  }, [busy, browsingRemote, loadRemoteDir])

  const handleAddRemoteProjectPath = useCallback(
    async (targetPath: string) => {
      if (busy || !targetPath.trim()) return
      setBusy(true)
      try {
        const added = await addProjectToDevice(selected, targetPath)
        if (added) {
          setBrowsingRemote(false)
          if (selected !== 0) {
            const res = await deviceNode(selected).catch(() => null)
            if (res?.overview) setOverview(res.overview)
          }
        }
      } catch (error) {
        toast.error(toErrorMessage(error))
      } finally {
        setBusy(false)
      }
    },
    [busy, selected]
  )

  const handleRemoveDevice = useCallback(
    async (device: Device) => {
      if (busy) return
      setBusy(true)
      try {
        await removeDevice(device.id)
        notifyDevicesChanged()
        useDevicesPanelStore.setState({ selected: 0 })
      } catch (error) {
        toast.error(toErrorMessage(error))
      } finally {
        setBusy(false)
      }
    },
    [busy]
  )

  const handleExportDevices = useCallback(async () => {
    try {
      const payload = await exportDeviceInventory()
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = "berth-devices.json"
      a.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      toast.error(t("opFailed", { message: toErrorMessage(error) }))
    }
  }, [t])

  const handleImportDevices = useCallback(
    async (file: File) => {
      try {
        const raw = JSON.parse(await file.text()) as {
          devices?: DeviceInventoryItem[]
          localProbeConfig?: DeviceProbeConfig
          probeTemplates?: ProbeMonitorTarget[]
        }
        const list = Array.isArray(raw)
          ? (raw as DeviceInventoryItem[])
          : (raw.devices ?? [])
        const localProbeConfig = Array.isArray(raw)
          ? undefined
          : raw.localProbeConfig
        const probeTemplates = Array.isArray(raw)
          ? undefined
          : raw.probeTemplates
        await importDeviceInventory(list, localProbeConfig, probeTemplates)
        // 清空本地探针配置缓存，确保使用导入后的最新配置（含本机与已存在设备）
        setProbeConfigOverrides({})
        notifyDevicesChanged()
        reload()
      } catch (error) {
        toast.error(t("opFailed", { message: toErrorMessage(error) }))
      }
    },
    [reload, t]
  )

  const handleSaveProbeConfig = useCallback(
    async (nextConfig: DeviceProbeConfig) => {
      if (probeDialogDeviceId == null) return
      const targetId = probeDialogDeviceId
      setProbeSaving(true)
      try {
        const saved = await setDeviceProbeConfig(targetId, nextConfig)
        setProbeConfigOverrides((prev) => ({ ...prev, [targetId]: saved }))
        setProbeDialogDeviceId(null)
        notifyDevicesChanged()
        reload()
        void fetchDeviceProbeSnapshot(targetId)
          .then((snap) =>
            setProbeSnapshots((prev) => ({ ...prev, [targetId]: snap }))
          )
          .catch(() => {})
      } catch (error) {
        toast.error(t("opFailed", { message: toErrorMessage(error) }))
      } finally {
        setProbeSaving(false)
      }
    },
    [probeDialogDeviceId, reload, t]
  )

  const handleOpenDeviceDetail = useCallback((id: number) => {
    useDevicesPanelStore.setState({ selected: id })
    setDetailTab("monitor")
    setDetailExpanded(true)
    requestAnimationFrame(() => {
      detailSectionRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      })
    })
  }, [])

  const runDeviceOp = useCallback(
    async (op: string, work: () => Promise<void>) => {
      if (opBusy) return
      setOpBusy(op)
      try {
        await work()
      } catch (error) {
        toast.error(
          t("opFailed", { message: errorText(toErrorMessage(error)) })
        )
      } finally {
        setOpBusy(null)
      }
    },
    [opBusy, t, errorText]
  )

  // 逐台升级在线的远端设备，结果写进 upgradeLog；本机走自己的更新入口，不在这里重启自己。
  // ponytail: 无头端不比版本，已是最新也会重下一次；要省就先比对方版本与最新 Release。
  const handleUpgradeAll = () =>
    void runDeviceOp("upgradeAll", async () => {
      const targets = devices.filter(
        (device) =>
          statusOf(device).state === "online" &&
          canOperateDevice(device, meshController)
      )
      const lines: string[] = []
      for (const device of targets) {
        setUpgradeLog([...lines, `${device.name} …`].join("\n"))
        const result = await upgradeDevice(device.id).then(
          (text) => text ?? t("upToDate"),
          (error) => errorText(toErrorMessage(error))
        )
        lines.push(`${device.name}: ${result}`)
      }
      setUpgradeLog(lines.length > 0 ? lines.join("\n") : null)
      reload()
      pollerRef.current?.triggerNow()
    })

  const totalProjectsForSelected =
    selected === 0 ? localFolders.length : (overview?.projects.length ?? 0)

  // 主机名 · 地址；组网设备的 target 是一串 NodeId，不显示，放进 title。
  const selectedStats = selectedMetric?.stats
  const selectedName = selected === 0 ? local?.host : selectedDevice?.name
  const selectedAddress =
    [
      selectedStats?.host !== selectedName ? selectedStats?.host : null,
      ...(selectedStats?.addrs ?? []).slice(0, 2),
    ]
      .filter(Boolean)
      .join(" · ") ||
    (selectedDevice && !isMeshTarget(selectedDevice.target)
      ? selectedDevice.target
      : "")

  const selectedDotClass =
    selectedState.state === "checking"
      ? STATUS_DOT.checking
      : levelDotClass(selectedHealth.level)

  const selectedReasonText =
    selectedHealth.reasons.length > 0
      ? `${t(`health.${selectedHealth.level}`)} · ${selectedHealth.reasons
          .slice(0, 2)
          .map(formatReason)
          .join(" · ")}`
      : null

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {/* 顶栏汇总与操作 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-2 sm:px-4">
        <div className="flex items-center gap-3 text-xs">
          <span className="font-medium text-foreground">{t("overview")}</span>
          <span className="text-muted-foreground">
            {t("online")}{" "}
            <span className="font-mono text-foreground">
              {summary.onlineCount}/{summary.total}
            </span>
          </span>
          {summary.alertCount > 0 && (
            <span className="font-medium text-destructive">
              {t("alerts")} {summary.alertCount}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {/* 探针卡片 / 列表表格 双视图切换 */}
          <div className="flex overflow-hidden rounded border border-input bg-muted/30 p-0.5">
            <button
              type="button"
              onClick={() => setOverviewView("cards")}
              title={t("probe.viewCards")}
              aria-label={t("probe.viewCards")}
              aria-pressed={overviewView === "cards"}
              className={cn(
                "flex h-6 w-6 items-center justify-center rounded-sm transition-colors",
                overviewView === "cards"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setOverviewView("table")}
              title={t("probe.viewTable")}
              aria-label={t("probe.viewTable")}
              aria-pressed={overviewView === "table"}
              className={cn(
                "flex h-6 w-6 items-center justify-center rounded-sm transition-colors",
                overviewView === "table"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <List className="h-3.5 w-3.5" />
            </button>
          </div>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (file) void handleImportDevices(file)
            }}
          />
          <button
            type="button"
            onClick={() => {
              setMeshPanelOpen((v) => !v)
              setAddingDevice(false)
            }}
            className={cn(
              "flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent",
              meshInfo?.joined &&
                !meshInfo.hubError &&
                "border-emerald-500/50 text-foreground"
            )}
          >
            <Network className="h-3.5 w-3.5" />
            {t("mesh")}
          </button>
          <button
            type="button"
            onClick={() => {
              setAddingDevice((v) => !v)
              setMeshPanelOpen(false)
            }}
            className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("addDevice")}
          </button>
          <button
            type="button"
            onClick={() => void handleExportDevices()}
            className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            title={t("exportList")}
            aria-label={t("exportList")}
          >
            <Download className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => importInputRef.current?.click()}
            className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            title={t("importList")}
            aria-label={t("importList")}
          >
            <Upload className="h-3.5 w-3.5" />
          </button>
          {devices.some((device) =>
            canOperateDevice(device, meshController)
          ) && (
            <button
              type="button"
              disabled={opBusy !== null}
              onClick={handleUpgradeAll}
              className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent disabled:opacity-40"
            >
              {opBusy === "upgradeAll" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ArrowUpCircle className="h-3.5 w-3.5" />
              )}
              {t("upgradeAll")}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              reload()
              pollerRef.current?.triggerNow()
            }}
            className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            title={t("refresh")}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {upgradeLog && (
        <div className="border-b border-border/60 bg-muted/20">
          <div className="flex items-center justify-between px-3 py-1.5 text-xs sm:px-4">
            <span className="font-medium text-muted-foreground">
              {t("upgradeAll")}
            </span>
            <button
              type="button"
              disabled={opBusy === "upgradeAll"}
              onClick={() => setUpgradeLog(null)}
              className="text-muted-foreground hover:text-foreground disabled:opacity-40"
            >
              {t("logsClose")}
            </button>
          </div>
          <pre className="max-h-48 overflow-auto px-3 pb-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all sm:px-4">
            {upgradeLog}
          </pre>
        </div>
      )}

      {/* 星型组网入网与状态栏 */}
      {meshPanelOpen && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-muted/20 px-3 py-2 sm:px-4">
          {meshError ? (
            <>
              <span role="alert" className="text-xs text-destructive">
                {meshError}
              </span>
              <button
                type="button"
                onClick={() => void refreshMesh()}
                className="h-7 rounded border border-input px-2 text-xs hover:bg-accent"
              >
                {t("refresh")}
              </button>
            </>
          ) : !meshInfo ? (
            <Loader2 aria-label={t("mesh")} className="size-3.5 animate-spin" />
          ) : meshInfo.joined ? (
            <>
              <span className="inline-flex items-center gap-1.5 font-mono text-xs text-foreground">
                <span
                  className={cn(
                    "h-2 w-2 rounded-full",
                    meshInfo.hubError ? "bg-destructive" : "bg-emerald-500"
                  )}
                />
                {meshInfo.hubUrl}
              </span>
              {meshInfo.hubError && (
                <span
                  role="status"
                  className="text-xs text-destructive"
                  title={meshInfo.hubError}
                >
                  {t("meshHubUnavailable")}
                </span>
              )}
              {!meshInfo.hubError && (
                <span className="text-xs text-muted-foreground">
                  {t(
                    meshController === true
                      ? "meshController"
                      : meshController === false
                        ? "meshMember"
                        : "meshUnconfirmed"
                  )}
                </span>
              )}
              {meshInfo.nodeId && (
                <span className="font-mono text-[11px] text-muted-foreground">
                  {meshInfo.nodeId.slice(0, 12)}
                </span>
              )}
              <div className="ml-auto flex items-center gap-1.5">
                {!meshInfo.hubError && importControls}
                <button
                  type="button"
                  disabled={meshBusy}
                  onClick={() => void handleMeshSync()}
                  className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent disabled:opacity-40"
                >
                  <RefreshCw className="h-3 w-3" />
                  {t("meshSync")}
                </button>
                <button
                  type="button"
                  disabled={meshBusy}
                  onClick={() => void handleMeshLeave()}
                  className="flex h-7 items-center gap-1 rounded border border-destructive/40 bg-background px-2.5 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-40"
                >
                  {t("meshLeave")}
                </button>
                <button
                  type="button"
                  onClick={() => setMeshPanelOpen(false)}
                  className="flex h-7 items-center rounded px-2 text-xs text-muted-foreground hover:bg-accent"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void handleMeshJoin()
              }}
              className="flex w-full flex-wrap items-center gap-2"
            >
              <input
                type="text"
                value={meshHubUrl}
                onChange={(e) => setMeshHubUrl(e.target.value)}
                placeholder={t("meshHubPlaceholder")}
                disabled={meshBusy}
                className="h-7 min-w-[200px] flex-1 rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
              />
              <input
                type="password"
                autoComplete="off"
                value={meshToken}
                onChange={(e) => setMeshToken(e.target.value)}
                placeholder={t("meshTokenPlaceholder")}
                disabled={meshBusy}
                className="h-7 w-44 rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
              />
              <input
                type="text"
                value={meshName}
                onChange={(e) => setMeshName(e.target.value)}
                placeholder={t("namePlaceholder")}
                disabled={meshBusy}
                className="h-7 w-32 rounded border border-input bg-background px-2 text-xs outline-none focus:border-ring"
              />
              <button
                type="submit"
                disabled={meshBusy || !meshHubUrl.trim() || !meshToken.trim()}
                className="flex h-7 items-center gap-1 rounded bg-primary px-3 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
              >
                <Check className="h-3.5 w-3.5" />
                {t("meshJoin")}
              </button>
              {importControls}
              <button
                type="button"
                onClick={() => setMeshPanelOpen(false)}
                className="flex h-7 items-center rounded px-2 text-xs text-muted-foreground hover:bg-accent"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </form>
          )}
        </div>
      )}

      {/* 添加设备表单 */}
      {addingDevice && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void handleAddDevice()
          }}
          className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-muted/20 px-3 py-2 sm:px-4"
        >
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder={t("namePlaceholder")}
            disabled={busy}
            className="h-7 w-32 rounded border border-input bg-background px-2 text-xs outline-none focus:border-ring sm:w-36"
          />
          <input
            type="text"
            value={newTarget}
            onChange={(e) => {
              setNewTarget(e.target.value)
              if (needPassword) {
                setNeedPassword(false)
                setNewPassword("")
              }
            }}
            placeholder={t("targetPlaceholder")}
            disabled={busy}
            className="h-7 min-w-[160px] flex-1 rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
          />
          {needPassword && (
            <input
              ref={passwordInputRef}
              type="password"
              autoComplete="current-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder={t("passwordPlaceholder")}
              disabled={busy}
              className="h-7 w-40 rounded border border-input bg-background px-2 text-xs outline-none focus:border-ring"
            />
          )}
          <button
            type="submit"
            disabled={
              busy || !newTarget.trim() || (needPassword && !newPassword)
            }
            className="flex h-7 items-center gap-1 rounded bg-primary px-3 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
          >
            <Check className="h-3.5 w-3.5" />
            {t("save")}
          </button>
          <button
            type="button"
            onClick={() => {
              setAddingDevice(false)
              setNeedPassword(false)
              setNewPassword("")
            }}
            className="flex h-7 items-center rounded px-2 text-xs text-muted-foreground hover:bg-accent"
          >
            <X className="h-3.5 w-3.5" />
          </button>
          {candidates.length > 0 && (
            <div className="flex w-full flex-wrap items-center gap-1 pt-0.5">
              <span className="text-[11px] text-muted-foreground">
                {t("sshConfigCandidates")}:
              </span>
              {candidates.slice(0, 12).map((alias) => (
                <button
                  key={alias}
                  type="button"
                  onClick={() => {
                    setNewTarget(alias)
                    if (!newName.trim()) setNewName(alias)
                  }}
                  className="rounded border border-border/60 bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {alias}
                </button>
              ))}
            </div>
          )}
        </form>
      )}

      {/* 主体：探针卡片网格（默认）或表格视图 + 选中设备趋势与运维详情 */}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {overviewView === "cards" ? (
          <div className="grid grid-cols-1 gap-3 p-3 sm:p-4 xl:grid-cols-2">
            {allIds.map((id) => {
              const isLocal = id === 0
              const dev = isLocal
                ? null
                : (devices.find((d) => d.id === id) ?? null)
              if (!isLocal && !dev) return null
              const st = isLocal
                ? { state: "online" as const, message: null, keyMissing: false }
                : statusOf(dev!)
              const m = metrics[id]
              const s = m?.stats
              const isOffline =
                !isLocal && (st.state === "offline" || Boolean(m?.error))
              const health = evaluateDeviceHealth(s, isOffline)
              const displayName = isLocal
                ? local?.host || t("local")
                : dev!.name
              const dotClass =
                st.state === "checking"
                  ? STATUS_DOT.checking
                  : levelDotClass(health.level)
              const subtitle =
                isOffline && m?.lastOkAt
                  ? t("age.lastSeen", { age: formatAge(m.lastOkAt) })
                  : isLocal
                    ? `${local?.os ?? ""} ${local?.arch ?? ""}`.trim()
                    : dev!.target

              return (
                <DeviceProbeCard
                  key={id}
                  name={displayName}
                  subtitle={subtitle}
                  meshPath={st.meshPath}
                  isLocal={isLocal}
                  selected={selected === id}
                  dotClass={dotClass}
                  os={s?.os ?? (isLocal ? local?.os : null)}
                  stats={s}
                  rxBps={m?.rxBps}
                  txBps={m?.txBps}
                  probeConfig={probeConfigOf(id)}
                  probeSnapshot={probeSnapshots[id] ?? null}
                  onSelect={() =>
                    useDevicesPanelStore.setState({ selected: id })
                  }
                  onOpenDetail={() => handleOpenDeviceDetail(id)}
                  onOpenConfig={
                    canOperate(id)
                      ? () => setProbeDialogDeviceId(id)
                      : undefined
                  }
                />
              )
            })}
          </div>
        ) : (
          <>
            {/* 手机窄屏：零横向滚动双行列表 */}
            <div className="divide-y divide-border/40 md:hidden">
              {allIds.map((id) => {
                const isLocal = id === 0
                const dev = isLocal
                  ? null
                  : (devices.find((d) => d.id === id) ?? null)
                if (!isLocal && !dev) return null
                const st = isLocal
                  ? {
                      state: "online" as const,
                      message: null,
                      keyMissing: false,
                    }
                  : statusOf(dev!)
                const m = metrics[id]
                const s = m?.stats
                const isOffline =
                  !isLocal && (st.state === "offline" || Boolean(m?.error))
                const health = evaluateDeviceHealth(s, isOffline)
                const cpuPct = s?.cpu.percent ?? null
                const memPct = s ? health.memPct : null
                const maxDisk = health.maxDiskPct
                const isSelected = selected === id
                const displayName = isLocal
                  ? local?.host || t("local")
                  : dev!.name
                const dotClass =
                  st.state === "checking"
                    ? STATUS_DOT.checking
                    : levelDotClass(health.level)
                const rowProbe = probeConfigOf(id)
                const rowFlag = regionFlag(rowProbe?.meta?.region)

                return (
                  <div
                    key={id}
                    onClick={() =>
                      useDevicesPanelStore.setState({ selected: id })
                    }
                    className={cn(
                      "cursor-pointer px-3 py-2 transition-colors hover:bg-accent/40",
                      isSelected && "bg-accent/70"
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            "h-2 w-2 shrink-0 rounded-full",
                            dotClass
                          )}
                        />
                        <DeviceOsIcon
                          os={s?.os ?? (isLocal ? local?.os : null)}
                        />
                        {rowFlag && (
                          <span
                            className="shrink-0 text-xs leading-none"
                            title={rowProbe?.meta?.region}
                          >
                            {rowFlag}
                          </span>
                        )}
                        <span className="truncate text-xs font-medium text-foreground">
                          {displayName}
                        </span>
                        <MeshPathBadge path={st.meshPath} />
                        {isLocal && (
                          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                            {t("local")}
                          </span>
                        )}
                        {rowProbe?.isWatcher && (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary">
                            <Eye className="h-2.5 w-2.5" />
                            {t("probe.watcher")}
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <HealthPips
                          level={health.level}
                          label={t(`health.${health.level}`)}
                        />
                        {canOperate(id) && (
                          <button
                            type="button"
                            title={t("terminal")}
                            onClick={(e) => {
                              e.stopPropagation()
                              void openTerminal(id)
                            }}
                            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <Terminal className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 pl-4 font-mono text-[11px] text-muted-foreground">
                      {s ? (
                        <>
                          <span>
                            {t("cols.cpu")}{" "}
                            <span
                              className={metricValueToneClass(health.cpuLevel)}
                            >
                              {(cpuPct ?? 0).toFixed(0)}%
                            </span>
                          </span>
                          <span>
                            {t("cols.mem")}{" "}
                            <span
                              className={metricValueToneClass(health.memLevel)}
                            >
                              {(memPct ?? 0).toFixed(0)}%
                            </span>
                          </span>
                          {maxDisk != null && (
                            <span>
                              {t("cols.disk")}{" "}
                              <span
                                className={metricValueToneClass(
                                  health.diskLevel
                                )}
                              >
                                {maxDisk.toFixed(0)}%
                              </span>
                            </span>
                          )}
                          {isOffline && m?.lastOkAt ? (
                            <span>
                              {t("age.lastSeen", {
                                age: formatAge(m.lastOkAt),
                              })}
                            </span>
                          ) : (
                            <span>
                              ↑{fmtRate(m?.txBps ?? 0)} ↓
                              {fmtRate(m?.rxBps ?? 0)}
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="truncate">
                          {isLocal
                            ? `${local?.os ?? ""} ${local?.arch ?? ""}`
                            : dev!.target}
                        </span>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* 桌面宽屏：8 列高密度群组总览表 */}
            <table className="hidden w-full border-collapse text-xs md:table">
              <thead className="sticky top-0 z-10 border-b border-border/60 bg-muted/40 text-[11px] text-muted-foreground backdrop-blur">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">
                    {t("cols.name")}
                  </th>
                  <th className="px-2 py-2 text-left font-medium">
                    {t("cols.cpu")}
                  </th>
                  <th className="px-2 py-2 text-left font-medium">
                    {t("cols.mem")}
                  </th>
                  <th className="px-2 py-2 text-left font-medium">
                    {t("cols.disk")}
                  </th>
                  <th className="px-2 py-2 text-left font-medium">
                    {t("cols.net")}
                  </th>
                  <th className="px-2 py-2 text-left font-medium">
                    {t("cols.load")}
                  </th>
                  <th className="px-2 py-2 text-left font-medium">
                    {t("cols.up")}
                  </th>
                  <th className="w-12 px-2 py-2 text-right font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40">
                {allIds.map((id) => {
                  const isLocal = id === 0
                  const dev = isLocal
                    ? null
                    : (devices.find((d) => d.id === id) ?? null)
                  if (!isLocal && !dev) return null
                  const st = isLocal
                    ? {
                        state: "online" as const,
                        message: null,
                        keyMissing: false,
                      }
                    : statusOf(dev!)
                  const m = metrics[id]
                  const s = m?.stats
                  const isOffline = !isLocal && st.state === "offline"
                  const health = evaluateDeviceHealth(s, isOffline)
                  const cpuPct = s?.cpu.percent ?? null
                  const memPct = s ? health.memPct : null
                  const maxDisk = health.maxDiskPct
                  const isSelected = selected === id
                  const displayName = isLocal
                    ? local?.host || t("local")
                    : dev!.name
                  const dotClass =
                    st.state === "checking"
                      ? STATUS_DOT.checking
                      : levelDotClass(health.level)
                  const rowProbe = probeConfigOf(id)
                  const rowFlag = regionFlag(rowProbe?.meta?.region)

                  return (
                    <tr
                      key={id}
                      onClick={() =>
                        useDevicesPanelStore.setState({ selected: id })
                      }
                      className={cn(
                        "cursor-pointer transition-colors hover:bg-accent/40",
                        isSelected && "bg-accent/70"
                      )}
                    >
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-2">
                          <span
                            className={cn(
                              "h-2 w-2 shrink-0 rounded-full",
                              dotClass
                            )}
                          />
                          <DeviceOsIcon
                            os={s?.os ?? (isLocal ? local?.os : null)}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 font-medium text-foreground">
                              {rowFlag && (
                                <span
                                  className="shrink-0 text-xs leading-none"
                                  title={rowProbe?.meta?.region}
                                >
                                  {rowFlag}
                                </span>
                              )}
                              <span className="truncate">{displayName}</span>
                              <MeshPathBadge path={st.meshPath} />
                              {isLocal && (
                                <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-normal text-muted-foreground">
                                  {t("local")}
                                </span>
                              )}
                              {rowProbe?.isWatcher && (
                                <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1 py-0.5 text-[10px] font-normal text-primary">
                                  <Eye className="h-2.5 w-2.5" />
                                  {t("probe.watcher")}
                                </span>
                              )}
                              <HealthPips
                                level={health.level}
                                label={
                                  health.level !== "ok"
                                    ? t(`health.${health.level}`)
                                    : undefined
                                }
                                className="shrink-0"
                              />
                            </div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {isOffline && m?.lastOkAt
                                ? t("age.lastSeen", {
                                    age: formatAge(m.lastOkAt),
                                  })
                                : s
                                  ? `${s.os} · ${s.arch}`
                                  : isLocal
                                    ? `${local?.os ?? ""} ${local?.arch ?? ""}`
                                    : dev!.target}
                            </div>
                          </div>
                        </div>
                      </td>

                      <td className="px-2 py-2 font-mono">
                        {cpuPct != null ? (
                          <div className="w-24 space-y-1">
                            <div className="flex justify-between text-[11px] tabular-nums">
                              <span
                                className={metricValueToneClass(
                                  health.cpuLevel
                                )}
                              >
                                {cpuPct.toFixed(0)}%
                              </span>
                              <span className="text-muted-foreground">
                                {s!.cpu.cores}c
                              </span>
                            </div>
                            <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                              <div
                                className={cn(
                                  "h-full transition-[width] duration-300 motion-reduce:transition-none",
                                  levelBarClass(health.cpuLevel)
                                )}
                                style={{ width: `${Math.min(100, cpuPct)}%` }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>

                      <td className="px-2 py-2 font-mono">
                        {memPct != null && s ? (
                          <div className="w-28 space-y-1">
                            <div className="flex justify-between text-[11px] tabular-nums">
                              <span
                                className={metricValueToneClass(
                                  health.memLevel
                                )}
                              >
                                {memPct.toFixed(0)}%
                              </span>
                              <span className="text-muted-foreground">
                                {fmtBytes(s.memory.used)}
                              </span>
                            </div>
                            <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                              <div
                                className={cn(
                                  "h-full transition-[width] duration-300 motion-reduce:transition-none",
                                  levelBarClass(health.memLevel)
                                )}
                                style={{ width: `${memPct}%` }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>

                      <td className="px-2 py-2 font-mono tabular-nums">
                        {maxDisk != null ? (
                          <span
                            className={metricValueToneClass(health.diskLevel)}
                          >
                            {maxDisk.toFixed(0)}%
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>

                      <td className="px-2 py-2 font-mono text-[11px] text-muted-foreground tabular-nums">
                        {s ? (
                          <div className="leading-tight">
                            <div>↑ {fmtRate(m?.txBps ?? 0)}</div>
                            <div>↓ {fmtRate(m?.rxBps ?? 0)}</div>
                          </div>
                        ) : (
                          "—"
                        )}
                      </td>

                      <td className="px-2 py-2 font-mono text-[11px] text-muted-foreground tabular-nums">
                        {s?.load ? s.load[0].toFixed(2) : "—"}
                      </td>

                      <td className="px-2 py-2 font-mono text-[11px] text-muted-foreground tabular-nums">
                        {fmtUptime(s?.uptime)}
                      </td>

                      <td
                        className="px-2 py-2 text-right"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {canOperate(id) && (
                          <button
                            type="button"
                            title={t("terminal")}
                            onClick={() => void openTerminal(id)}
                            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <Terminal className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </>
        )}

        {/* 下半区：展开态显示完整详情（趋势折线图 / 磁盘明细 / 系统信息 / 工作项目 / 运维操作） */}
        {detailExpanded && (
          <div
            ref={detailSectionRef}
            className="border-t border-border/60 p-3 sm:p-4"
          >
            {/* 详情头部：设备身份 + 健康原因 + 操作按钮 */}
            <div className="flex flex-wrap items-start justify-between gap-2 pb-3">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      selectedDotClass
                    )}
                  />
                  <DeviceOsIcon
                    os={
                      selectedMetric?.stats?.os ??
                      (selected === 0 ? local?.os : null)
                    }
                  />
                  {selectedFlag && (
                    <span
                      className="shrink-0 text-sm leading-none"
                      title={selectedProbeConfig?.meta?.region}
                    >
                      {selectedFlag}
                    </span>
                  )}
                  <span className="shrink-0 text-sm font-semibold">
                    {selected === 0
                      ? local?.host || t("local")
                      : (selectedDevice?.name ?? "")}
                  </span>
                  {selectedProbeConfig?.isWatcher && (
                    <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                      <Eye className="h-3 w-3" />
                      {t("probe.watcher")}
                    </span>
                  )}
                  {selectedAddress && (
                    <span
                      className="min-w-0 truncate font-mono text-xs text-muted-foreground"
                      title={selectedDevice?.target}
                    >
                      {selectedAddress}
                    </span>
                  )}
                  {overview?.version && (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      v{overview.version}
                    </span>
                  )}
                  {selectedDevice && selectedState.transport && (
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] uppercase",
                        selectedState.transport !== "ssh"
                          ? "bg-emerald-500/15 text-emerald-500"
                          : "bg-muted text-muted-foreground"
                      )}
                    >
                      {selectedState.transport}
                    </span>
                  )}
                  <MeshPathBadge path={selectedState.meshPath} />
                  {selectedDevice && selectedState.rttMs != null && (
                    <span
                      className={cn(
                        "shrink-0 font-mono text-[11px]",
                        selectedState.degraded
                          ? "text-amber-500"
                          : "text-muted-foreground"
                      )}
                    >
                      {selectedState.rttMs} ms
                    </span>
                  )}
                  {overview?.activeTerminals != null &&
                    overview.activeTerminals > 0 && (
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {t("activeTerminals", {
                          count: overview.activeTerminals,
                        })}
                      </span>
                    )}
                  <HealthPips
                    level={selectedHealth.level}
                    label={t(`health.${selectedHealth.level}`)}
                  />
                  {selectedMetric?.lastOkAt && (
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {selectedOffline
                        ? t("age.lastSeen", {
                            age: formatAge(selectedMetric.lastOkAt),
                          })
                        : formatAge(selectedMetric.lastOkAt)}
                    </span>
                  )}
                </div>

                {selectedReasonText && (
                  <div
                    className={cn(
                      "pl-4 font-mono text-[11px]",
                      levelToneClass(selectedHealth.level)
                    )}
                  >
                    {selectedReasonText}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {/* 监控 / 工作项目 分段切换 */}
                <div
                  role="tablist"
                  className="flex overflow-hidden rounded border border-input bg-muted/30 p-0.5 text-xs"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === "monitor"}
                    onClick={() => setDetailTab("monitor")}
                    className={cn(
                      "h-6 rounded-sm px-2.5 transition-colors",
                      detailTab === "monitor"
                        ? "bg-background font-medium text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {t("tabs.monitor")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === "projects"}
                    onClick={() => setDetailTab("projects")}
                    className={cn(
                      "h-6 rounded-sm px-2.5 transition-colors",
                      detailTab === "projects"
                        ? "bg-background font-medium text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {t("tabs.projects")} ({totalProjectsForSelected})
                  </button>
                </div>

                {canOperate(selected) && (
                  <>
                    <button
                      type="button"
                      onClick={() => setProbeDialogDeviceId(selected)}
                      className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent"
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                      {t("probe.config")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void openTerminal(selected)}
                      className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent"
                    >
                      <Terminal className="h-3.5 w-3.5" />
                      {t("terminal")}
                    </button>
                  </>
                )}
                {selectedDevice && (
                  <>
                    {!isMeshTarget(selectedDevice.target) && (
                      <button
                        type="button"
                        onClick={() =>
                          void setupDeviceSshKey(
                            selectedDevice.target,
                            selectedDevice.name
                          )
                        }
                        className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent"
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                        {t("setupKey")}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        void reconnectDevice(selectedDevice.id).catch((error) =>
                          toast.error(
                            t("opFailed", { message: toErrorMessage(error) })
                          )
                        )
                        void recheck(selectedDevice)
                        pollerRef.current?.triggerNow(selectedDevice.id)
                      }}
                      className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      {t("reconnect")}
                    </button>
                    {!canOperate(
                      selectedDevice.id
                    ) ? null : selectedDevice.node ? (
                      <>
                        <button
                          type="button"
                          disabled={opBusy !== null}
                          onClick={() =>
                            void runDeviceOp("restart", async () => {
                              const res = await restartDeviceServe(
                                selectedDevice.id
                              )
                              if (res.output)
                                setRemoteLogs({
                                  deviceId: selectedDevice.id,
                                  text: res.output,
                                })
                              pollerRef.current?.triggerNow(selectedDevice.id)
                            })
                          }
                          className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent disabled:opacity-40"
                        >
                          <RotateCw className="h-3.5 w-3.5" />
                          {t("restartServe")}
                        </button>
                        <button
                          type="button"
                          disabled={opBusy !== null}
                          onClick={() =>
                            void runDeviceOp("logs", async () => {
                              const res = await fetchDeviceLogs(
                                selectedDevice.id,
                                200
                              )
                              setRemoteLogs({
                                deviceId: selectedDevice.id,
                                text: res.logs,
                              })
                            })
                          }
                          className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent disabled:opacity-40"
                        >
                          <FileText className="h-3.5 w-3.5" />
                          {t("logs")}
                        </button>
                        <button
                          type="button"
                          disabled={opBusy !== null}
                          onClick={() =>
                            void runDeviceOp("upgrade", async () => {
                              const res = await upgradeDevice(selectedDevice.id)
                              setRemoteLogs({
                                deviceId: selectedDevice.id,
                                text: res || t("upToDate"),
                              })
                              reload()
                              pollerRef.current?.triggerNow(selectedDevice.id)
                            })
                          }
                          className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent disabled:opacity-40"
                        >
                          <ArrowUpCircle className="h-3.5 w-3.5" />
                          {t("selfUpdate")}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={opBusy !== null}
                        onClick={() =>
                          void runDeviceOp("install", async () => {
                            await installDeviceBerth(selectedDevice.id)
                            notifyDevicesChanged()
                            reload()
                          })
                        }
                        className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs hover:bg-accent disabled:opacity-40"
                      >
                        <Download className="h-3.5 w-3.5" />
                        {t("installBerth")}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRemoveDevice(selectedDevice)}
                      className="flex h-7 items-center gap-1 rounded border border-input bg-background px-2.5 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      {t("remove")}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setDetailExpanded(false)}
                  title={t("probe.collapseDetail")}
                  aria-label={t("probe.collapseDetail")}
                  className="flex h-7 w-7 items-center justify-center rounded border border-input bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* 远端服务日志查看器 */}
            {remoteLogs && remoteLogs.deviceId === selected && (
              <div className="rounded-md border bg-muted/20">
                <div className="flex items-center justify-between border-b px-3 py-1.5 text-xs">
                  <span className="font-medium text-muted-foreground">
                    {t("logs")}
                  </span>
                  <button
                    type="button"
                    onClick={() => setRemoteLogs(null)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    {t("logsClose")}
                  </button>
                </div>
                <pre className="max-h-64 overflow-auto p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all">
                  {remoteLogs.text}
                </pre>
              </div>
            )}

            {/* Tab 1：监控概览（实时趋势折线图 + 磁盘明细 + 系统信息） */}
            {detailTab === "monitor" && (
              <div className="space-y-3">
                {selectedMetric?.error && !selectedMetric.stats && (
                  <div className="rounded border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                    {selectedMetric.error === "device.noBerth"
                      ? t("noBerth")
                      : selectedMetric.error === "device.berthOutdated"
                        ? t("outdated")
                        : errorText(selectedMetric.error)}
                  </div>
                )}

                {selectedMetric?.stats && (
                  <>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                      <MetricChart
                        title={t("cols.cpu")}
                        subtitle={`${selectedMetric.stats.cpu.cores}c`}
                        currentDisplay={`${selectedMetric.stats.cpu.percent.toFixed(1)}%`}
                        level={selectedHealth.cpuLevel}
                        points={cpuSeries}
                        now={now}
                        thresholds={CPU_THRESHOLDS}
                        formatValue={(v) => `${v.toFixed(0)}%`}
                        labels={chartLabels}
                      />

                      <MetricChart
                        title={t("cols.mem")}
                        subtitle={`${fmtBytes(selectedMetric.stats.memory.used)} / ${fmtBytes(selectedMetric.stats.memory.total)}`}
                        currentDisplay={`${selectedHealth.memPct.toFixed(0)}%`}
                        level={selectedHealth.memLevel}
                        points={memSeries}
                        now={now}
                        thresholds={MEM_THRESHOLDS}
                        formatValue={(v) => `${v.toFixed(0)}%`}
                        labels={chartLabels}
                        footer={
                          selectedMetric.stats.swap.total > 0 ? (
                            <div className="flex justify-between font-mono text-[11px] text-muted-foreground">
                              <span>{t("swap")}</span>
                              <span>
                                {fmtBytes(selectedMetric.stats.swap.used)} /{" "}
                                {fmtBytes(selectedMetric.stats.swap.total)}
                              </span>
                            </div>
                          ) : undefined
                        }
                      />

                      <MetricChart
                        title={t("cols.net")}
                        subtitle={`↑ ${fmtRate(selectedMetric.txBps)} · ↓ ${fmtRate(selectedMetric.rxBps)}`}
                        currentDisplay={fmtRate(
                          selectedMetric.rxBps + selectedMetric.txBps
                        )}
                        points={netSeries}
                        now={now}
                        accentColor="#38bdf8"
                        formatValue={(v) => fmtRate(v)}
                        labels={chartLabels}
                      />
                    </div>

                    {/* 24 小时网络延迟曲线（有历史样本时显示） */}
                    <DeviceProbeHistoryChart history={probeHistory} />

                    {/* 磁盘明细 + 系统信息 */}
                    <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                      {selectedMetric.stats.disks.length > 0 && (
                        <div className="rounded border border-border/60 bg-card/40 p-2.5 lg:col-span-2">
                          <div className="mb-2 text-[11px] font-medium text-foreground">
                            {t("disks")}
                          </div>
                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                            {selectedMetric.stats.disks.map((disk) => {
                              const pct = percentOf(disk.used, disk.total)
                              const diskLv = levelOf(pct, DISK_THRESHOLDS)
                              return (
                                <div
                                  key={disk.mount}
                                  className="space-y-1 text-[11px]"
                                >
                                  <div className="flex justify-between gap-2 font-mono">
                                    <span className="truncate text-foreground">
                                      {disk.mount}
                                    </span>
                                    <span className="shrink-0 tabular-nums text-muted-foreground">
                                      <span
                                        className={metricValueToneClass(diskLv)}
                                      >
                                        {pct.toFixed(0)}%
                                      </span>{" "}
                                      · {fmtBytes(disk.used)} /{" "}
                                      {fmtBytes(disk.total)}
                                    </span>
                                  </div>
                                  <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                                    <div
                                      className={cn(
                                        "h-full transition-[width] duration-300 motion-reduce:transition-none",
                                        levelBarClass(diskLv)
                                      )}
                                      style={{ width: `${pct}%` }}
                                    />
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      )}

                      <div
                        className={cn(
                          "rounded border border-border/60 bg-card/40 p-2.5",
                          selectedMetric.stats.disks.length === 0 &&
                            "lg:col-span-3"
                        )}
                      >
                        <div className="mb-2 text-[11px] font-medium text-foreground">
                          {t("system.title")}
                        </div>
                        <dl className="space-y-1.5 text-[11px]">
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-muted-foreground">
                              {t("system.os")}
                            </dt>
                            <dd className="truncate font-mono text-foreground">
                              {selectedMetric.stats.os} ·{" "}
                              {selectedMetric.stats.arch}
                            </dd>
                          </div>
                          {selectedMetric.stats.load && (
                            <div className="flex items-center justify-between gap-2">
                              <dt className="text-muted-foreground">
                                {t("system.load")}
                              </dt>
                              <dd className="font-mono tabular-nums text-foreground">
                                {selectedMetric.stats.load
                                  .map((v) => v.toFixed(2))
                                  .join(" · ")}
                              </dd>
                            </div>
                          )}
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-muted-foreground">
                              {t("system.uptime")}
                            </dt>
                            <dd className="font-mono tabular-nums text-foreground">
                              {fmtUptime(selectedMetric.stats.uptime)}
                            </dd>
                          </div>
                          {overview?.version && (
                            <div className="flex items-center justify-between gap-2">
                              <dt className="text-muted-foreground">
                                {t("system.version")}
                              </dt>
                              <dd className="font-mono text-foreground">
                                v{overview.version}
                              </dd>
                            </div>
                          )}
                        </dl>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Tab 2：工作项目配置 + 搜索筛选 + 远端目录浏览器 */}
            {detailTab === "projects" && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {totalProjectsForSelected > 5 && (
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
                        <input
                          type="text"
                          value={projectQuery}
                          onChange={(e) => setProjectQuery(e.target.value)}
                          placeholder={t("filterProjects")}
                          className="h-6 w-36 rounded border border-input bg-background pl-6 pr-2 text-xs outline-none focus:border-ring sm:w-44"
                        />
                      </div>
                    )}

                    {selected === 0 ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleAddLocalProject()}
                        className="flex h-6 items-center gap-1 rounded border border-input bg-background px-2 text-xs hover:bg-accent"
                      >
                        <FolderPlus className="h-3.5 w-3.5" />
                        {t("addProject")}
                      </button>
                    ) : (
                      selectedDevice?.node &&
                      canOperate(selected) && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            if (browsingRemote) {
                              setBrowsingRemote(false)
                            } else {
                              setBrowsingRemote(true)
                              void loadRemoteDir(null)
                            }
                          }}
                          className="flex h-6 items-center gap-1 rounded border border-input bg-background px-2 text-xs hover:bg-accent"
                        >
                          <FolderPlus className="h-3.5 w-3.5" />
                          {t("addProject")}
                        </button>
                      )
                    )}
                  </div>
                </div>

                {/* 目录浏览器：远程浏览器下支持本机(id=0)与远端节点设备逐层点选目录添加为项目 */}
                {browsingRemote && canOperate(selected) && (
                  <div className="space-y-1.5 rounded border border-border/60 bg-muted/20 p-2">
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        void loadRemoteDir(remotePathInput)
                      }}
                      className="flex flex-wrap items-center gap-1"
                    >
                      <button
                        type="button"
                        title={t("parentDir")}
                        disabled={remoteDirLoading || !remoteDirPath}
                        onClick={() =>
                          void loadRemoteDir(parentPathOf(remoteDirPath))
                        }
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-input bg-background text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                      >
                        <CornerLeftUp className="h-3.5 w-3.5" />
                      </button>
                      <input
                        type="text"
                        value={remotePathInput}
                        onChange={(e) => setRemotePathInput(e.target.value)}
                        placeholder={t("projectPathPlaceholder")}
                        className="h-7 min-w-[140px] flex-1 rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
                      />
                      <button
                        type="button"
                        disabled={busy || !remotePathInput.trim()}
                        onClick={() =>
                          void handleAddRemoteProjectPath(remotePathInput)
                        }
                        className="flex h-7 items-center gap-1 rounded bg-primary px-2.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
                      >
                        <Check className="h-3.5 w-3.5" />
                        {t("addCurrentDir")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setBrowsingRemote(false)}
                        className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-accent"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </form>

                    {remoteSubdirs.length > 0 && (
                      <div className="max-h-48 divide-y divide-border/30 overflow-y-auto rounded border border-border/50 bg-background">
                        {remoteSubdirs.map((dirName) => (
                          <button
                            key={dirName}
                            type="button"
                            disabled={remoteDirLoading}
                            onClick={() =>
                              void loadRemoteDir(
                                joinRemotePath(remoteDirPath, dirName)
                              )
                            }
                            className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent/50"
                          >
                            <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            <span className="truncate font-mono text-foreground">
                              {dirName}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 项目列表（限高可滚动） */}
                {selected === 0
                  ? filteredLocalFolders.length > 0 && (
                      <div className="max-h-60 divide-y divide-border/40 overflow-y-auto rounded border border-border/60">
                        {filteredLocalFolders.map((folder) => (
                          <div
                            key={folder.id}
                            className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                          >
                            <span className="truncate font-medium text-foreground">
                              {folder.name}
                            </span>
                            <span className="truncate font-mono text-[11px] text-muted-foreground">
                              {folder.path}
                            </span>
                          </div>
                        ))}
                      </div>
                    )
                  : filteredRemoteProjects.length > 0 && (
                      <div className="max-h-60 divide-y divide-border/40 overflow-y-auto rounded border border-border/60">
                        {filteredRemoteProjects.map((proj) => (
                          <div
                            key={proj.path}
                            className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                          >
                            <span className="truncate font-medium text-foreground">
                              {proj.name}
                            </span>
                            <span className="truncate font-mono text-[11px] text-muted-foreground">
                              {proj.path}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 折叠态底栏：仅占一行紧凑高度，点击展开选中设备的趋势折线图与项目详情 */}
      {!detailExpanded && (
        <div
          onClick={() => setDetailExpanded(true)}
          className="flex shrink-0 cursor-pointer items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-3 py-1.5 transition-colors hover:bg-accent/40 sm:px-4"
        >
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span
              className={cn("h-2 w-2 shrink-0 rounded-full", selectedDotClass)}
            />
            <DeviceOsIcon
              os={
                selectedMetric?.stats?.os ?? (selected === 0 ? local?.os : null)
              }
            />
            {selectedFlag && (
              <span
                className="shrink-0 text-xs leading-none"
                title={selectedProbeConfig?.meta?.region}
              >
                {selectedFlag}
              </span>
            )}
            <span className="truncate font-medium text-foreground">
              {selected === 0
                ? local?.host || t("local")
                : (selectedDevice?.name ?? "")}
            </span>
            <HealthPips
              level={selectedHealth.level}
              label={t(`health.${selectedHealth.level}`)}
              className="shrink-0"
            />
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              setDetailExpanded(true)
            }}
            title={t("probe.expandDetail")}
            aria-label={t("probe.expandDetail")}
            className="flex h-6 items-center gap-1 rounded border border-input bg-background px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ChevronUp className="h-3.5 w-3.5" />
            <span>{t("probe.expandDetail")}</span>
          </button>
        </div>
      )}
      <DeviceProbeConfigDialog
        open={probeDialogDeviceId != null && canOperate(probeDialogDeviceId)}
        deviceName={
          probeDialogDeviceId === 0
            ? local?.host || t("local")
            : (devices.find((d) => d.id === probeDialogDeviceId)?.name ?? "")
        }
        initialConfig={
          probeDialogDeviceId != null
            ? probeConfigOf(probeDialogDeviceId)
            : null
        }
        saving={probeSaving}
        onClose={() => setProbeDialogDeviceId(null)}
        onSave={handleSaveProbeConfig}
        onAppliedAll={() => {
          setProbeConfigOverrides({})
          notifyDevicesChanged()
          reload()
        }}
      />
    </div>
  )
}
