"use client"

import { useEffect, useMemo, useState } from "react"
import type { LaunchbarOption } from "@/components/launchbar/types"
import {
  canOperateDevice,
  deviceNode,
  useDeviceSnapshotStore,
  type Device,
  type NodeOverview,
} from "@/lib/devices"
import { subscribe } from "@/lib/platform"
import {
  boundedDeviceReplica,
  replicaScopeFromDeviceId,
} from "@/lib/replica/bounded-device-replica"
import type { RemoteEnvTarget } from "@/lib/types"

/** 宿主内置「工作环境」选择项的稳定 id（不写入 launchbar.json 与 localStorage）。 */
export const REMOTE_ENV_ITEM_ID = "__berth_remote_env__"

export function encodeRemoteEnvValue(target: RemoteEnvTarget): string {
  return JSON.stringify({
    deviceId: target.deviceId,
    remoteCwd: target.remoteCwd,
  })
}

export function decodeRemoteEnvValue(raw: string): RemoteEnvTarget | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { deviceId?: unknown }).deviceId === "number" &&
      Number.isFinite((parsed as { deviceId: number }).deviceId) &&
      typeof (parsed as { remoteCwd?: unknown }).remoteCwd === "string" &&
      (parsed as { remoteCwd: string }).remoteCwd.trim().length > 0
    ) {
      return {
        deviceId: (parsed as { deviceId: number }).deviceId,
        remoteCwd: (parsed as { remoteCwd: string }).remoteCwd,
      }
    }
  } catch {
    // 非法值视为本机
  }
  return null
}

/** 提取跨平台路径的末段目录名（兼容 `/` 与 `\`）。 */
export function projectBasename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "")
  if (!trimmed) return path
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/** 按设备构造所有可用的远端节点项目选项（不含默认「本机」项）。 */
export function buildRemoteEnvOptions(
  devices: readonly Device[],
  overviews: ReadonlyMap<number, NodeOverview | null>
): LaunchbarOption[] {
  const options: LaunchbarOption[] = []
  for (const device of devices) {
    if (!device.node) continue
    const seen = new Set<string>()
    const overview = overviews.get(device.id)
    for (const project of overview?.projects ?? []) {
      const path = project.path?.trim()
      if (!path || seen.has(path)) continue
      seen.add(path)
      const labelName = project.name?.trim() || projectBasename(path)
      options.push({
        value: encodeRemoteEnvValue({ deviceId: device.id, remoteCwd: path }),
        label: `${device.name} · ${labelName}`,
      })
    }
    for (const rawPath of device.shown ?? []) {
      const path = rawPath.trim()
      if (!path || seen.has(path)) continue
      seen.add(path)
      options.push({
        value: encodeRemoteEnvValue({ deviceId: device.id, remoteCwd: path }),
        label: `${device.name} · ${projectBasename(path)}`,
      })
    }
  }
  return options
}

function readCachedOverviews(
  nodeDeviceIds: readonly number[]
): Map<number, NodeOverview | null> {
  const map = new Map<number, NodeOverview | null>()
  for (const id of nodeDeviceIds) {
    const scope = replicaScopeFromDeviceId(id)
    const cached =
      boundedDeviceReplica.get<NodeOverview>(scope, "folders", "overview")
        ?.value ?? null
    map.set(id, cached)
  }
  return map
}

/**
 * 收集所有已装 `berth` 的远端节点设备上已添加的项目，供启动栏「环境」选择器使用。
 * 当 `enabled` 为 false（如远端项目自身启动栏或群组成员添加）时不做任何订阅与请求。
 */
export function useRemoteEnvOptions(enabled: boolean): LaunchbarOption[] {
  const devices = useDeviceSnapshotStore((state) => state.devices)
  const meshController = useDeviceSnapshotStore((state) => state.meshController)
  // 只列本机能操作的设备：组网里不是管理端时，别的组网设备启动不了
  const nodeDevices = useMemo(
    () =>
      enabled
        ? devices.filter(
            (item) =>
              Boolean(item.node) && canOperateDevice(item, meshController)
          )
        : [],
    [devices, enabled, meshController]
  )
  const nodeDeviceIdsKey = useMemo(
    () => nodeDevices.map((item) => item.id).join(","),
    [nodeDevices]
  )
  const nodeDeviceIds = useMemo(
    () =>
      nodeDeviceIdsKey
        ? nodeDeviceIdsKey.split(",").map((id) => Number(id))
        : [],
    [nodeDeviceIdsKey]
  )

  const [liveOverviews, setLiveOverviews] = useState<
    Map<number, NodeOverview | null>
  >(() => new Map())

  useEffect(() => {
    if (!enabled || nodeDeviceIds.length === 0) {
      return
    }
    let disposed = false
    let unsubscribe: (() => void) | null = null
    const idSet = new Set(nodeDeviceIds)

    const adopt = (
      deviceId: number,
      overview: NodeOverview,
      preferExisting = false
    ) => {
      boundedDeviceReplica.upsert(
        replicaScopeFromDeviceId(deviceId),
        "folders",
        "overview",
        overview
      )
      setLiveOverviews((prev) => {
        if (preferExisting && prev.get(deviceId)) return prev
        const next = new Map(prev)
        next.set(deviceId, overview)
        return next
      })
    }

    const initial = readCachedOverviews(nodeDeviceIds)

    const unhydrate = boundedDeviceReplica.onHydrated(() => {
      if (disposed) return
      for (const id of nodeDeviceIds) {
        const hydrated = boundedDeviceReplica.get<NodeOverview>(
          replicaScopeFromDeviceId(id),
          "folders",
          "overview"
        )?.value
        if (hydrated) adopt(id, hydrated, true)
      }
    })

    void subscribe<{ deviceId: number; overview?: NodeOverview }>(
      "device://node",
      (payload) => {
        if (!disposed && idSet.has(payload.deviceId) && payload.overview) {
          adopt(payload.deviceId, payload.overview)
        }
      }
    )
      .then((off) => {
        if (disposed) off()
        else unsubscribe = off
      })
      .catch(() => {})

    for (const id of nodeDeviceIds) {
      if (initial.get(id)) continue
      void deviceNode(id)
        .then((node) => {
          if (!disposed && node.overview) adopt(id, node.overview, true)
        })
        .catch(() => {})
    }

    return () => {
      disposed = true
      unhydrate()
      unsubscribe?.()
    }
  }, [enabled, nodeDeviceIds])

  return useMemo(() => {
    if (!enabled || nodeDevices.length === 0) return []
    const merged = readCachedOverviews(nodeDeviceIds)
    for (const [id, overview] of liveOverviews) {
      if (overview) merged.set(id, overview)
    }
    return buildRemoteEnvOptions(nodeDevices, merged)
  }, [enabled, nodeDevices, nodeDeviceIds, liveOverviews])
}
