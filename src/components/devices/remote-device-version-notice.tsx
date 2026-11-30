"use client"

import { useEffect, useState } from "react"
import { AlertTriangle } from "lucide-react"
import { useTranslations } from "next-intl"
import { useDeviceOverview, useDeviceSnapshotStore } from "@/lib/devices"
import { parseDeviceFolderId } from "@/lib/transport/device"
import { getCurrentAppVersion } from "@/lib/updater"
import { cn } from "@/lib/utils"

let cachedLocalVersionPromise: Promise<string> | null = null

function loadLocalAppVersion(): Promise<string> {
  if (!cachedLocalVersionPromise) {
    cachedLocalVersionPromise = getCurrentAppVersion()
  }
  return cachedLocalVersionPromise
}

/** 测试用：重置本机版本号缓存。 */
export function resetLocalAppVersionCacheForTest() {
  cachedLocalVersionPromise = null
}

function useLocalAppVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    void loadLocalAppVersion().then((value) => {
      if (!cancelled) setVersion(value)
    })
    return () => {
      cancelled = true
    }
  }, [])
  return version
}

function RemoteDeviceVersionNoticeInner({
  deviceId,
  className,
}: {
  deviceId: number
  className?: string
}) {
  const t = useTranslations("PanelError")
  const overview = useDeviceOverview(deviceId)
  const deviceName = useDeviceSnapshotStore(
    (state) => state.devices.find((item) => item.id === deviceId)?.name ?? null
  )
  const localVersion = useLocalAppVersion()

  if (!overview || !localVersion || localVersion === "unknown") return null
  if (overview.version && overview.version === localVersion) return null

  const device = deviceName || overview.host || t("remoteDeviceFallback")
  const message = overview.version
    ? t("versionMismatch", {
        device,
        remote: overview.version,
        local: localVersion,
      })
    : t("versionUnknown", {
        device,
        local: localVersion,
      })

  return (
    <div
      role="status"
      data-remote-version-warning
      className={cn(
        "flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs leading-relaxed text-amber-700 dark:text-amber-300",
        className
      )}
    >
      <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{message}</span>
    </div>
  )
}

/**
 * 远程设备版本与本机不一致时展示非阻塞警示条；本机项目零开销直接返回 null。
 */
export function RemoteDeviceVersionNotice({
  folderId,
  className,
}: {
  folderId?: number | null
  className?: string
}) {
  const parsed = folderId != null ? parseDeviceFolderId(folderId) : null
  if (!parsed) return null
  return (
    <RemoteDeviceVersionNoticeInner
      deviceId={parsed.deviceId}
      className={className}
    />
  )
}
