"use client"

import { useEffect, useState } from "react"
import { toErrorMessage } from "@/lib/app-error"
import { isRemoteBrowser } from "@/lib/transport/detect"
import { deviceStats } from "@/lib/transport/device"
import { useDeviceMetricsStore } from "@/stores/device-metrics-store"
import {
  createDevicePoller,
  NORMAL_POLL_MS,
  REMOTE_POLL_MS,
  type DevicePollerController,
} from "./device-poller"

/** 正在要资源数据的界面（空间栏、设备页）各要哪些设备。 */
const wanted = new Map<symbol, readonly number[]>()
let poller: DevicePollerController | null = null

/** 全窗口只有一个采集器，采集所有界面要的设备的并集；没人要就停。 */
function sync() {
  const ids = [...new Set([...wanted.values()].flat())]
  if (ids.length === 0) {
    poller?.dispose()
    poller = null
    document.removeEventListener("visibilitychange", onVisibility)
    return
  }
  if (!poller) {
    poller = createDevicePoller({
      intervalOf: (id) =>
        id === 0 && !isRemoteBrowser() ? NORMAL_POLL_MS : REMOTE_POLL_MS,
      fetchOne: deviceStats,
      onSuccess: (id, stats) =>
        useDeviceMetricsStore.getState().recordSuccess(id, stats, Date.now()),
      onError: (id, error) =>
        useDeviceMetricsStore.getState().recordError(id, toErrorMessage(error)),
    })
    document.addEventListener("visibilitychange", onVisibility)
    onVisibility()
  }
  poller.setIds(ids)
}

function onVisibility() {
  poller?.setPaused(document.hidden)
}

/** 界面开着时采集这些设备的 CPU / 内存 / 硬盘 / 网速，写入 `useDeviceMetricsStore`；窗口隐藏时暂停。 */
export function useDevicePolling(ids: readonly number[]) {
  const key = ids.join(",")
  const [owner] = useState(() => Symbol())
  useEffect(() => {
    // 换设备时原地更新，中间不清空：清空会停掉采集器，还在的设备又从头采
    if (key) wanted.set(owner, key.split(",").map(Number))
    else wanted.delete(owner)
    sync()
  }, [key, owner])
  useEffect(
    () => () => {
      wanted.delete(owner)
      sync()
    },
    [owner]
  )
}

/** 立即重采一台（不给就全部），并清掉它的失败退避。 */
export function pollDevicesNow(id?: number) {
  poller?.triggerNow(id)
}
