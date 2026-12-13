/**
 * Hub 共享项目地址簿（`device_project`）：跨端发现、发布/撤销与按需打开。
 *
 * 架构边界：
 * - 轻量目录来自 `hubSyncList("device_project")`（只含项目名、所属 `nodeId`、设备名、脱敏 `gitRemote`）；
 * - 节点在线状态直接复用设备列表唯一来源 `useDeviceSnapshotStore`（按 `mesh://<node_id>` 精确匹配）；
 * - 跨端打开时先按需调用 `hubSyncGetItem` 取节点内目录路径引用，再复用现有 `connectDevice` + `showDeviceProject`
 *   通路直达原节点；节点离线时明确拒绝打开，绝不静默转向其他节点。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  listDevices,
  meshSync,
  notifyDevicesChanged,
  showDeviceProject,
  useDeviceSnapshotStore,
  type Device,
  type DeviceState,
  type MeshSyncResult,
} from "@/lib/devices"
import {
  canWriteHubSync,
  connectDevice,
  getHubSessionKey,
  hubSyncGetItem,
  hubSyncList,
  hubSyncRefresh,
  hubSyncStatus,
  mergeCatalogSnapshotMonotonic,
  mergeSyncHeaderMonotonic,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
  type DeviceProjectBody,
  type DeviceProjectMeta,
  type HubSyncStatus,
  type SyncItemHeader,
} from "@/lib/transport"

const MESH_TARGET_PREFIX = "mesh://"

/** 供前端消费的跨端共享项目视图模型（绝不合并不同 checkout）。 */
export interface SharedDeviceProject {
  /** Hub 内稳定唯一 ID（`<node_id>:<hash>`）。 */
  id: string
  revision: number
  seq: number
  name: string
  nodeId: string
  deviceName: string
  gitRemote: string | null
  /** 所属空间/项目组名（可选）。 */
  spaceName: string | null
  /** 是否所属空间主目录。 */
  isMain: boolean
  /** 所属空间是否置顶。 */
  pinned: boolean
  updatedAt: number
  /** 是否属于本机节点。 */
  isLocal: boolean
  /** 匹配到的本地 `Device.id`（本机或尚未同步到本地设备列表时为 `null`）。 */
  deviceId: number | null
  /** 是否尚未同步到本地设备列表（点击打开时可自动触发一次 `meshSync` 发现）。 */
  needsDeviceSync: boolean
  /** 所属节点当前是否在线（本机恒为 `true`）。 */
  online: boolean
  /** 是否允许执行打开操作（远端在线或待自动同步新节点时可尝试打开；明确离线时禁用）。 */
  canOpen: boolean
  /** 是否存在同名不同 checkout，用于界面展示所属设备或 gitRemote 区分提示。 */
  hasDuplicateName: boolean
}

/** 跨端打开共享项目失败原因码。 */
export type SharedDeviceProjectOpenErrorCode =
  | "device_offline"
  | "device_not_found"
  | "body_missing"

/** 跨端打开共享项目时的显式错误（绝不静默转向其他节点）。 */
export class SharedDeviceProjectOpenError extends Error {
  readonly code: SharedDeviceProjectOpenErrorCode

  constructor(code: SharedDeviceProjectOpenErrorCode, message: string) {
    super(message)
    this.name = "SharedDeviceProjectOpenError"
    this.code = code
  }
}

/** 跨端打开共享项目的返回结果。 */
export interface OpenedSharedDeviceProject {
  /** 目标设备 ID（本机项目为 `null`）。 */
  deviceId: number | null
  /** 目标节点内的项目绝对路径。 */
  path: string
  /** 是否命中本地有界 LRU 缓存。 */
  fromCache: boolean
  /** 是否命中服务端 `304 Not Modified`（0 正文传输）。 */
  notModified: boolean
}

/** 从 `Device.target` 中解析 `mesh://<node_id>` 的节点 ID；非 Mesh 设备返回 `null`。 */
export function parseMeshNodeId(target: string): string | null {
  const trimmed = target.trim()
  if (!trimmed.startsWith(MESH_TARGET_PREFIX)) return null
  const nodeId = trimmed.slice(MESH_TARGET_PREFIX.length).trim()
  return nodeId.length > 0 ? nodeId : null
}

/**
 * 将 Hub 轻量目录与本地设备在线状态关联，生成跨端共享项目地址簿列表。
 *
 * 严格保留每条独立 checkout（绝不按 `name` 或 `gitRemote` 自动合并），仅标注 `hasDuplicateName`。
 */
export function buildSharedDeviceProjects(
  headers: SyncItemHeader<DeviceProjectMeta>[],
  devices: Device[],
  statusOf: (device: Device) => DeviceState,
  localNodeId: string | null
): SharedDeviceProject[] {
  const deviceByNodeId = new Map<string, Device>()
  for (const device of devices) {
    const nodeId = parseMeshNodeId(device.target)
    if (nodeId) {
      deviceByNodeId.set(nodeId, device)
    }
  }

  const activeHeaders = headers.filter((h) => !h.deleted)
  const nameCounts = new Map<string, number>()
  for (const header of activeHeaders) {
    const name = header.meta?.name?.trim() || header.id
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  }

  const list: SharedDeviceProject[] = activeHeaders.map((header) => {
    const meta = header.meta ?? {
      name: header.id,
      nodeId: "",
      deviceName: "",
      updatedAt: header.updated_at,
    }
    const name = meta.name?.trim() || meta.spaceName?.trim() || header.id
    const nodeId = meta.nodeId?.trim() || ""
    const isLocal = Boolean(localNodeId && nodeId === localNodeId)
    const matchedDevice = isLocal ? null : (deviceByNodeId.get(nodeId) ?? null)
    const needsDeviceSync =
      !isLocal && matchedDevice === null && Boolean(nodeId)
    const online = isLocal
      ? true
      : matchedDevice
        ? statusOf(matchedDevice).state === "online"
        : false

    return {
      id: header.id,
      revision: header.revision,
      seq: header.seq,
      name,
      nodeId,
      deviceName: matchedDevice?.name || meta.deviceName || nodeId,
      gitRemote: meta.gitRemote ?? null,
      spaceName: meta.spaceName?.trim() || null,
      isMain: meta.isMain ?? true,
      pinned: Boolean(meta.pinned),
      updatedAt: meta.updatedAt ?? header.updated_at,
      isLocal,
      deviceId: matchedDevice?.id ?? null,
      needsDeviceSync,
      online,
      canOpen: isLocal
        ? true
        : matchedDevice !== null
          ? online
          : needsDeviceSync,
      hasDuplicateName: (nameCounts.get(name) ?? 0) > 1,
    }
  })

  // 在线优先，其次置顶优先，再次按更新时间倒序，同时间按 id 稳定排序。
  list.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.id.localeCompare(b.id)
  })
  return list
}

/**
 * 与后端 `device_project_item_id` 对齐的实例标识：`<node_id>:<sha256(canonical_path)[..16B] hex>`。
 * 用于侧栏按实例（而非项目名）精确排重，不触发任何正文下载（R15）。
 */
export async function computeDeviceProjectItemId(
  nodeId: string,
  path: string
): Promise<string> {
  const bytes = new TextEncoder().encode(path)
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  const hex = Array.from(new Uint8Array(digest).slice(0, 16))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
  return `${nodeId}:${hex}`
}

/**
 * R15：仅按实例 ID 过滤已出现在 `listFolders` 中的远端共享项目，绝不按名称排重。
 * 同一设备两个不同路径均名为 `backend` 时，即使第一个已展示，第二个仍保持可见。
 */
export function filterUnshownHubRemoteProjects(
  sharedHubProjects: readonly SharedDeviceProject[],
  shownInstanceIds: ReadonlySet<string>
): SharedDeviceProject[] {
  return sharedHubProjects.filter(
    (project) => !project.isLocal && !shownInstanceIds.has(project.id)
  )
}

/** 供测试注入依赖与显式激活焦点的打开器选项。 */
export interface OpenSharedDeviceProjectDeps {
  getItem?: typeof hubSyncGetItem<DeviceProjectBody, DeviceProjectMeta>
  connect?: typeof connectDevice
  showRemote?: typeof showDeviceProject
  /** 尚未匹配到本地设备记录时触发一次同网设备同步（默认 `meshSync`）。 */
  syncPeers?: () => Promise<MeshSyncResult>
  /** 同步后重新读取本地设备列表（默认 `listDevices`）。 */
  fetchDevices?: () => Promise<Device[]>
  /** 同步后通知设备快照刷新（默认 `notifyDevicesChanged`）。 */
  notifyDevices?: () => void
  /** 远端打开成功后显式切换工作区焦点的回调（R08）。 */
  onActivate?: (target: {
    deviceId: number | null
    path: string
  }) => void | Promise<void>
}

/**
 * 跨端打开共享项目：
 * - 已知设备明确离线时立即拒绝，绝不静默转向其他节点；
 * - 若为同 Hub 新设备尚未同步到本地设备列表，先自动执行一次 `meshSync` 刷新并匹配 `mesh://<node_id>`；
 * - 在线时按需调用 `hubSyncGetItem` 取目标目录引用，并经 `connectDevice` + `showDeviceProject` 直达原节点。
 */
export async function openSharedDeviceProject(
  project: SharedDeviceProject,
  deps?: OpenSharedDeviceProjectDeps
): Promise<OpenedSharedDeviceProject> {
  let targetDeviceId = project.deviceId

  if (!project.isLocal) {
    if (targetDeviceId !== null && !project.online) {
      throw new SharedDeviceProjectOpenError(
        "device_offline",
        `节点 ${project.deviceName} 当前离线，无法打开其项目`
      )
    }

    if (targetDeviceId === null) {
      if (!project.nodeId) {
        throw new SharedDeviceProjectOpenError(
          "device_not_found",
          `未在设备列表中找到目标节点 ${project.deviceName}`
        )
      }
      const syncPeers = deps?.syncPeers ?? meshSync
      const fetchDevices = deps?.fetchDevices ?? listDevices
      const notifyDevices = deps?.notifyDevices ?? notifyDevicesChanged
      let syncedPeers: MeshSyncResult | null = null
      try {
        syncedPeers = await syncPeers()
        notifyDevices()
      } catch {
        // 同步失败继续尝试读取本地设备表，若仍找不到则抛出 device_not_found。
      }

      const peerInfo = syncedPeers?.peers.find(
        (p) => p.node_id === project.nodeId
      )
      if (peerInfo && !peerInfo.online) {
        throw new SharedDeviceProjectOpenError(
          "device_offline",
          `节点 ${project.deviceName} 当前离线，无法打开其项目`
        )
      }

      const refreshed = await fetchDevices().catch(() => [] as Device[])
      const matched = refreshed.find(
        (d) => parseMeshNodeId(d.target) === project.nodeId
      )
      if (!matched) {
        throw new SharedDeviceProjectOpenError(
          "device_not_found",
          `未在设备列表中找到目标节点 ${project.deviceName}`
        )
      }
      targetDeviceId = matched.id
    }
  }

  const read = deps?.getItem
    ? await deps.getItem("device_project", project.id)
    : await hubSyncGetItem<DeviceProjectBody, DeviceProjectMeta>(
        "device_project",
        project.id
      )
  const path = read.item?.body?.path?.trim()
  if (!path) {
    throw new SharedDeviceProjectOpenError(
      "body_missing",
      `未获取到项目 ${project.name} 的目录引用`
    )
  }

  if (!project.isLocal && targetDeviceId !== null) {
    const connect = deps?.connect ?? connectDevice
    const showRemote = deps?.showRemote ?? showDeviceProject
    connect(targetDeviceId)
    await showRemote(targetDeviceId, path, true)
  }

  if (deps?.onActivate) {
    await deps.onActivate({ deviceId: targetDeviceId, path })
  }

  return {
    deviceId: targetDeviceId,
    path,
    fromCache: read.fromCache,
    notModified: read.notModified,
  }
}

/**
 * React Hook：实时订阅 Hub `device_project` 地址簿并与本地设备在线状态合并。
 */
export function useSharedDeviceProjects() {
  const devices = useDeviceSnapshotStore((s) => s.devices)
  const statusOf = useDeviceSnapshotStore((s) => s.statusOf)

  const [status, setStatus] = useState<HubSyncStatus | null>(null)
  const [headers, setHeaders] = useState<SyncItemHeader<DeviceProjectMeta>[]>(
    []
  )

  const reloadCatalog = useCallback(async () => {
    try {
      const [nextStatus, nextHeaders] = await Promise.all([
        hubSyncStatus(),
        hubSyncList<DeviceProjectMeta>("device_project"),
      ])
      setStatus(nextStatus)
      setHeaders(nextHeaders)
    } catch {
      // 单机或未就绪时保持空状态，不打断本地功能。
    }
  }, [])

  const sessionKeyRef = useRef<string | null>(null)
  const fetchSeqRef = useRef(0)

  useEffect(() => {
    let active = true
    let offs: Array<() => void> = []

    const fetchLatest = async () => {
      const reqSeq = ++fetchSeqRef.current
      try {
        const [nextStatus, nextHeaders] = await Promise.all([
          hubSyncStatus(),
          hubSyncList<DeviceProjectMeta>("device_project"),
        ])
        if (!active || reqSeq !== fetchSeqRef.current) return
        const nextKey = getHubSessionKey(nextStatus)
        const sameSession = sessionKeyRef.current === nextKey
        sessionKeyRef.current = nextKey
        setStatus(nextStatus)
        setHeaders((prev) =>
          mergeCatalogSnapshotMonotonic(prev, nextHeaders, sameSession)
        )
      } catch {
        // 单机或未就绪时保持空状态，不打断本地功能。
      }
    }

    void (async () => {
      try {
        // O03：先建立订阅，再拉取快照并单调合并，消灭组件挂载空窗漏更新。
        const unsubs = await Promise.all([
          subscribeHubSyncChanges<DeviceProjectMeta>((header) => {
            if (!active || header.kind !== "device_project") return
            setHeaders((prev) => mergeSyncHeaderMonotonic(prev, header))
          }),
          subscribeHubSyncCatalogSynced(() => {
            if (!active) return
            void fetchLatest()
          }),
          subscribeHubSyncStatus((next) => {
            if (!active) return
            const nextKey = getHubSessionKey(next)
            const changed =
              sessionKeyRef.current !== null &&
              sessionKeyRef.current !== nextKey
            sessionKeyRef.current = nextKey
            setStatus(next)
            if (changed) {
              setHeaders([])
              void fetchLatest()
            }
          }),
        ])
        if (active) {
          offs = unsubs
        } else {
          for (const off of unsubs) off()
        }
      } catch {
        // 非桌面测试环境忽略订阅异常。
      }
      if (active) {
        await fetchLatest()
      }
    })()

    return () => {
      active = false
      for (const off of offs) off()
    }
  }, [])

  const projects = useMemo(
    () =>
      buildSharedDeviceProjects(
        headers,
        devices,
        statusOf,
        status?.nodeId ?? null
      ),
    [headers, devices, statusOf, status?.nodeId]
  )

  // 当 Hub 目录出现尚未同步到本地设备列表的新同网节点时，静默触发一次 meshSync 自动发现。
  const syncedMissingNodesRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!status?.configured || !status.online) return
    const missing = projects
      .filter(
        (p) => p.needsDeviceSync && !syncedMissingNodesRef.current.has(p.nodeId)
      )
      .map((p) => p.nodeId)
    if (missing.length === 0) return
    for (const nodeId of missing) {
      syncedMissingNodesRef.current.add(nodeId)
    }
    void meshSync()
      .then(() => {
        notifyDevicesChanged()
      })
      .catch(() => {
        // 后台自动发现失败不阻断用户操作，点击打开时仍会重试。
      })
  }, [projects, status?.configured, status?.online])

  const refresh = useCallback(async () => {
    const next = await hubSyncRefresh()
    setStatus(next)
    await reloadCatalog()
    return next
  }, [reloadCatalog])

  return {
    status,
    canWrite: canWriteHubSync(status),
    projects,
    openProject: openSharedDeviceProject,
    refresh,
  }
}
