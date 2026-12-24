import {
  assertBackendHostEnvironment,
  isLocalDesktop,
  isRemoteBrowser,
} from "./detect"
import type { Transport } from "./types"
import { RemoteTransport } from "./remote-transport"
import { ElectronTransport } from "./electron-transport"
import { withTimeline } from "@/lib/diagnostics/timeline"
import { installPerfBridge, withPerf } from "@/lib/perf"
import {
  deviceCall,
  deviceSession,
  hasRemoteDevices,
  parseDeviceRef,
  routeArgs,
  routeHeaders,
  subscribeDevice,
  subscribeDevices,
} from "./device"

export type { Transport, UnsubscribeFn, CallOptions } from "./types"
export {
  isDesktop,
  isHeadlessHost,
  isLocalDesktop,
  isRemoteBrowser,
} from "./detect"
export {
  ElectronTransport,
  isTerminalChannelCapable,
  type TerminalChannelPacket,
  type TerminalChannelRegistration,
} from "./electron-transport"
export { RemoteTransport } from "./remote-transport"
export { isNetworkTerminal } from "./terminal-network"
export {
  isRemoteLiteMode,
  setRemoteLiteMode,
  useRemoteLiteMode,
  useRemoteLiteStore,
} from "./remote-lite"
export {
  HUB_SYNC_CATALOG_SYNCED_EVENT,
  HUB_SYNC_CHANGE_EVENT,
  HUB_SYNC_STATUS_EVENT,
  MODEL_PROVIDERS_CHANGED_EVENT,
  canWriteHubSync,
  canWriteTextLibrary,
  hasTextLibrary,
  getHubSessionKey,
  hubSyncDeleteItem,
  hubSyncGetItem,
  hubSyncList,
  hubSyncListSharedFolders,
  hubSyncPutItem,
  hubSyncRefresh,
  hubSyncSetFolderShared,
  hubSyncStatus,
  isHubSyncConflict,
  hubSyncApplyAsset,
  hubSyncListLocalAssets,
  hubSyncPublishAsset,
  isHubSyncNotConfiguredError,
  isHubSyncOfflineError,
  mergeCatalogSnapshotMonotonic,
  mergeSyncHeaderMonotonic,
  parseHubSyncError,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
  subscribeModelProvidersChanged,
  type ApplyHubAssetResult,
  type DeviceProjectBody,
  type DeviceProjectMeta,
  type HubAssetKind,
  type HubSyncCatalogSyncedPayload,
  type HubSyncErrorCode,
  type HubSyncReadResult,
  type HubSyncStatus,
  type HubSyncWriteResult,
  type LocalExpertAsset,
  type LocalHubAssetsSnapshot,
  type LocalPromptAsset,
  type LocalSkillAsset,
  type ParsedHubSyncError,
  type PublishHubAssetResult,
  type SyncConflict,
  type SyncItem,
  type SyncItemHeader,
  type SyncKind,
} from "./hub-sync"

let _shellTransport: Transport | null = null
let _baseTransport: Transport | null = null

function createDesktopTransport(): Transport {
  assertBackendHostEnvironment()
  // Install the developer console bridge once (no-op in production / SSR).
  installPerfBridge()
  const base: Transport = isLocalDesktop()
    ? new ElectronTransport()
    : new RemoteTransport()
  _baseTransport = base
  // Wrap with perf proxy when enabled; returns base unchanged when disabled.
  return withTimeline(withDeviceRouting(withPerf(base)))
}

/** 仅供终端流等底层模块访问原始桌面传输实例（例如 Electron 的终端通道注册）。 */
export function getBaseTransport(): Transport | null {
  return _baseTransport
}

/** 到这台设备 GUI 的会话（`./device`）：本机回环端口由 `device.connect` 给出。 */
function device(deviceId: number) {
  return deviceSession(deviceId, async () => {
    const { deviceConnect } = await import("@/lib/devices")
    return (await deviceConnect(deviceId)).port
  })
}

/** 连上这台设备的 GUI（对方未运行时在后台重试）；连上后它的终端进入本机终端清单。 */
export function connectDevice(deviceId: number): void {
  device(deviceId)
}

/**
 * 本机界面自身的状态：参数里虽然带着对方的身份（如对方终端的 tab），也只在本机读写，不按参数路由。
 */
const LOCAL_STATE_COMMANDS = new Set(["list_primary_tabs", "save_primary_tabs"])

/** 指向对方的调用发给那台设备（见 `./device`），其余照旧走本机。 */
export function withDeviceRouting(base: Transport): Transport {
  return {
    async call(command, args, options) {
      if (LOCAL_STATE_COMMANDS.has(command))
        return base.call(command, args, options)
      // 无已注册/已连接远端设备且未显式指定目标设备时，走本机零拷贝快路径跳过参数扫描。
      if (!options?.device && !hasRemoteDevices())
        return base.call(command, args, options)
      const routed = routeArgs(args)
      // 设备 0 是本机：设备级调用传 0 与不传一样，按参数路由。
      const target = options?.device || routed?.deviceId
      if (target == null) return base.call(command, args, options)
      if (routed && routed.deviceId !== target)
        throw new Error("a call cannot span two devices")
      return deviceCall(
        device(target),
        target,
        command,
        routed?.args ?? args ?? {},
        undefined,
        options?.signal,
        options?.onCall
      )
    },
    async callRaw(command, body, headers) {
      const routed = routeHeaders(headers)
      if (!routed) return base.callRaw!(command, body, headers)
      return deviceCall(
        device(routed.deviceId),
        routed.deviceId,
        command,
        body,
        routed.headers
      )
    },
    async subscribe<T>(event: string, handler: (payload: T) => void) {
      // 按对方终端 id 订阅的事件（如 `terminal://exit/<id>`）只在那台设备上订。
      const at = event.indexOf("berth-device://")
      const ref = at < 0 ? null : parseDeviceRef(event.slice(at))
      const handle = handler as (payload: unknown) => void
      if (ref)
        return subscribeDevice(
          device(ref.deviceId),
          event.slice(0, at) + ref.value,
          handle
        )
      const local = await base.subscribe(event, handler)
      const remote = subscribeDevices(event, handle)
      return () => {
        local()
        remote()
      }
    },
    isDesktop: () => base.isDesktop(),
  }
}

export function getTransport(): Transport {
  if (!_shellTransport) {
    _shellTransport = createDesktopTransport()
  }
  return _shellTransport
}

/**
 * 远程浏览器模式下探测受 cookie 鉴权的只读壁纸端点 `/__berth/background`。
 * 返回 `undefined` 表示非远程模式或对端尚未支持该端点（调用方回退到旧 RPC）。
 */
export async function probeRemoteBackgroundUrl(): Promise<
  string | null | undefined
> {
  if (!isRemoteBrowser()) return undefined
  try {
    const probe = await fetch("/__berth/background", {
      method: "HEAD",
      credentials: "same-origin",
      cache: "no-store",
    })
    if (probe.headers.get("x-berth-background") !== "1") return undefined
    if (probe.status === 404) return null
    if (!probe.ok) return undefined
    const etag = probe.headers.get("etag")
    return etag
      ? `/__berth/background?v=${encodeURIComponent(etag)}`
      : "/__berth/background"
  } catch {
    return undefined
  }
}
