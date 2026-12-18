"use client"

/**
 * 设备的共用部件：设备列表与在线状态、错误文案、打开设备面板（官方 `devices` 插件）。
 * 侧栏项目列表按设备分组显示；设备管理在插件面板里。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import { toErrorMessage } from "@/lib/app-error"
import { subscribe } from "@/lib/platform"
import {
  activeMeshPath,
  checkDevice,
  listDevices,
  localDevice,
  meshStatus,
  needsKeySetup,
  nodeOnline,
  useDeviceSnapshotStore,
  useDevicesPanelStore,
  type Device,
  type DeviceCheck,
  type DeviceState,
  type NodeChannelStatus,
} from "@/lib/devices"
import { openDevicesOverviewTab } from "@/components/devices/device-actions"
import { useTerminalRuntimeStore } from "@/stores/terminal-runtime-store"

export type DeviceStatus = DeviceState["state"]

/** 设备在线状态点的颜色。 */
export const STATUS_DOT: Record<DeviceStatus, string> = {
  checking: "bg-muted-foreground/40 animate-pulse",
  online: "bg-emerald-500",
  offline: "bg-muted-foreground/40",
}

/** 后端 `device.*` 错误码 → i18n 键；其他消息（ssh 原文）原样显示。 */
const ERROR_KEYS = {
  "device.nameRequired": "errors.nameRequired",
  "device.nameTaken": "errors.nameTaken",
  "device.targetInvalid": "errors.targetInvalid",
  "device.timeout": "errors.timeout",
  "device.authRequired": "errors.authRequired",
  "device.authFailed": "errors.authFailed",
  "device.meshParamsRequired": "errors.meshParamsRequired",
  "device.meshNotJoined": "errors.meshNotJoined",
  "device.offline": "errors.offline",
  "device.berthOutdated": "errors.berthOutdated",
  "device.desktopInstall": "errors.desktopInstall",
  "device.notController": "errors.notController",
} as const

export function useDeviceErrorText() {
  const t = useTranslations("Folder.sidebar.devices")
  return useCallback(
    (message: string | null | undefined) => {
      const key = message
        ? ERROR_KEYS[message as keyof typeof ERROR_KEYS]
        : undefined
      return key ? t(key) : (message ?? "")
    },
    [t]
  )
}

/** 设备列表，`reload` 重读。 */
function useDeviceList() {
  const t = useTranslations("Folder.sidebar.devices")
  const [devices, setDevices] = useState<Device[]>([])
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let cancelled = false
    listDevices()
      .then((list) => {
        if (!cancelled) setDevices(list)
      })
      .catch((error) => {
        if (!cancelled)
          toast.error(t("loadFailed"), { description: toErrorMessage(error) })
      })
    return () => {
      cancelled = true
    }
  }, [revision, t])

  const reload = useCallback(() => setRevision((n) => n + 1), [])
  return { devices, reload }
}

/**
 * 各设备能否连上：设备列表读到时检测一次（不轮询），`recheck` 重新检测；节点设备在 ssh 测得通之后
 * 以节点连接的状态为准（后端推送）。检测时对方装没装 Berth 变了就重读列表。
 */
function useDeviceStatus(devices: Device[], onChanged: () => void) {
  const [status, setStatus] = useState<
    Record<number, { state: DeviceStatus; message: string | null }>
  >({})
  const [nodeStatus, setNodeStatus] = useState<
    Record<number, NodeChannelStatus>
  >({})
  // nodeStatus 的同步副本，供探测 effect 读取（由下方推送回调写入）
  const nodeStatusRef = useRef<Record<number, NodeChannelStatus>>({})
  // 各设备上一次确定的在线 / 离线（不含 checking），判断掉线与恢复用
  const settledRef = useRef<Record<number, "online" | "offline">>({})
  // 心跳 RTT 单独存：每台设备每 5 秒推一次、每次都变，混在 nodeStatus 里会让 statusOf 换引用、
  // 侧栏整个项目列表跟着重渲（#19）。只有设备面板显示它。
  const [rtt, setRtt] = useState<Record<number, number | null>>({})
  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | null = null
    void subscribe<{
      deviceId: number
      status: NodeChannelStatus
    }>("device://node-status", (payload) => {
      if (disposed) return
      // 设备掉线 / 恢复：那台设备上的终端显示断开 / 自动重连。按上一次在线 / 离线比（中间的 checking
      // 跳过）；首次就在线没断过，不重连。
      const now = nodeOnline(payload.status)
      if (now !== "checking") {
        const before = settledRef.current[payload.deviceId]
        settledRef.current[payload.deviceId] = now
        const runtime = useTerminalRuntimeStore.getState()
        if (before === "online" && now === "offline")
          runtime.markTransportDisconnected(payload.deviceId)
        else if (before === "offline" && now === "online")
          void runtime.reattachAfterReconnect(payload.deviceId)
      }
      const nextRtt =
        "rtt_ms" in payload.status ? (payload.status.rtt_ms ?? null) : null
      setRtt((prev) =>
        prev[payload.deviceId] === nextRtt
          ? prev
          : { ...prev, [payload.deviceId]: nextRtt }
      )
      const before = nodeStatusRef.current[payload.deviceId]
      if (before && sameLink(before, payload.status)) return
      nodeStatusRef.current = {
        ...nodeStatusRef.current,
        [payload.deviceId]: payload.status,
      }
      setNodeStatus(nodeStatusRef.current)
    })
      .then((off) => {
        if (disposed) off()
        else unsubscribe = off
      })
      .catch(() => {})
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  // 没有记录即「检测中」；只在 await 之后写状态。
  const probe = useCallback(
    async (device: Device) => {
      const result: DeviceCheck = await checkDevice(
        device.target,
        device.id
      ).catch((error) => ({ ok: false, message: toErrorMessage(error) }))
      // 对方刚装上 / 卸掉 Berth：重读列表，设备换成对应的样子。
      if (result.ok && Boolean(result.node) !== Boolean(device.node))
        onChanged()
      setStatus((prev) => ({
        ...prev,
        [device.id]: {
          state: result.ok ? "online" : "offline",
          message: result.message,
        },
      }))
      return result
    },
    [onChanged]
  )

  // 只在设备列表变化时探测；节点状态经 ref 读取，推送更新不重跑探测。
  useEffect(() => {
    devices.forEach((device) => {
      // 常驻节点通道已在线时不再重复发一次性 device.check（如勾选项目触发列表刷新时）。
      const node = nodeStatusRef.current[device.id] ?? device.node?.status
      if (device.node && nodeOnline(node) === "online") return
      void probe(device)
    })
  }, [devices, probe])

  const recheck = useCallback(
    (device: Device) => {
      setStatus((prev) => {
        const next = { ...prev }
        delete next[device.id]
        return next
      })
      return probe(device)
    },
    [probe]
  )

  const statusOf = useCallback(
    (device: Device): DeviceState => {
      const checked = status[device.id]
      const node = nodeStatus[device.id] ?? device.node?.status
      const nodeLive = nodeOnline(node) === "online"
      const current =
        device.node && node && (nodeLive || checked?.state !== "offline")
          ? {
              state: nodeOnline(node),
              message: "error" in node ? node.error : null,
            }
          : checked
      const state = current?.state ?? "checking"
      const transport =
        node && (node.state === "online" || node.state === "degraded")
          ? (node.transport ?? "ssh")
          : null
      const degraded = node?.state === "degraded"
      const reasonCode =
        node && (node.state === "offline" || node.state === "failed")
          ? (node.reason_code ?? null)
          : null
      return {
        state,
        message: current?.message ?? null,
        keyMissing: state === "offline" && needsKeySetup(current?.message),
        transport,
        meshPath: activeMeshPath(node),
        degraded,
        reasonCode,
      }
    },
    [nodeStatus, status]
  )
  return { statusOf, recheck, rtt }
}

/** 除 RTT 外的连接状态是否相同（RTT 由 `rtt` 单独跟踪）。 */
function sameLink(a: NodeChannelStatus, b: NodeChannelStatus) {
  return (
    JSON.stringify({ ...a, rtt_ms: undefined }) ===
    JSON.stringify({ ...b, rtt_ms: undefined })
  )
}

/** 探测设备并写入 `useDeviceSnapshotStore`：挂在窗口外壳，切换侧栏视图不卸载、不重复探测。 */
export function DevicesProvider({ children }: { children: ReactNode }) {
  const { devices, reload } = useDeviceList()
  const { statusOf, recheck, rtt } = useDeviceStatus(devices, reload)
  useEffect(() => {
    useDeviceSnapshotStore.setState({ devices, statusOf, recheck, reload })
  }, [devices, statusOf, recheck, reload])
  useEffect(() => {
    useDeviceSnapshotStore.setState({ rtt })
  }, [rtt])
  useEffect(() => {
    void localDevice()
      .then((local) => useDeviceSnapshotStore.setState({ local }))
      .catch(() => {})
  }, [])
  // 管理端身份随设备列表一起刷新（授予 / 取消后点刷新或下次重读列表即生效）
  useEffect(() => {
    // meshStatus 内部把管理端身份写入 store，这里只为触发刷新
    void meshStatus().catch(() => {})
  }, [devices])
  return children
}

/** 打开中心区多机设备面板并选中 `deviceId`。 */
export function openDevicesPanel(deviceId?: number) {
  if (deviceId != null) {
    // 先清再设：同一台设备再点一次也通知面板
    useDevicesPanelStore.setState({ selected: null })
  }
  openDevicesOverviewTab(deviceId)
}
