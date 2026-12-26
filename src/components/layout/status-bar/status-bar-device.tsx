"use client"

import { Monitor } from "lucide-react"
import { useTranslations } from "next-intl"
import { openDevicePage } from "@/components/devices/device-actions"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useDeviceSnapshotStore } from "@/lib/devices"
import { deviceOf } from "@/lib/transport/device"
import { cn } from "@/lib/utils"

/** 当前项目所在的设备；连不上时标红，点击打开它的设备页面。 */
export function StatusBarDevice() {
  const t = useTranslations("Folder.sidebar.devices")
  const { activeFolder } = useActiveFolder()
  const id = deviceOf(activeFolder?.id)
  const name = useDeviceSnapshotStore((s) =>
    id === 0
      ? s.local?.host
      : s.devices.find((device) => device.id === id)?.name
  )
  const offline = useDeviceSnapshotStore((s) => {
    const device = s.devices.find((item) => item.id === id)
    return device ? s.statusOf(device).state === "offline" : false
  })
  if (!name) return null
  const label = `${t("openPage")}: ${name}`
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={() => openDevicePage(id)}
      className="flex h-[22px] min-w-0 items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-foreground/5 hover:text-foreground"
    >
      <Monitor
        aria-hidden
        className={cn(
          "size-3.5 shrink-0",
          offline ? "text-destructive" : "text-info"
        )}
      />
      <span className="max-w-40 truncate">{name}</span>
    </button>
  )
}
