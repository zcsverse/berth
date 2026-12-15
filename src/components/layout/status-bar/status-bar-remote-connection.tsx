"use client"

import { useEffect, useState } from "react"
import { WifiOff } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  getRemoteBrowserBridge,
  type RemoteConnectionStatus,
} from "@/lib/transport/detect"
import { cn } from "@/lib/utils"

const NORMAL_STATUS: RemoteConnectionStatus = {
  offline: false,
  stalledMs: 0,
}

/**
 * 远程浏览器访问的断线 / 卡顿提醒：状态栏可见时接管 `remote/shim.js` 的展示，
 * 状态栏隐藏（如手机软键盘弹出）或卸载时释放控制权，由 shim 自动回退顶部浮层兜底。
 */
export function StatusBarRemoteConnection({
  visible = true,
  className,
}: {
  visible?: boolean
  className?: string
}) {
  const t = useTranslations("Folder.statusBar.remoteConnection")
  const [status, setStatus] = useState<RemoteConnectionStatus>(NORMAL_STATUS)

  useEffect(() => {
    const bridge = getRemoteBrowserBridge()
    if (!bridge?.subscribeConnectionStatus) return
    return bridge.subscribeConnectionStatus(setStatus)
  }, [])

  useEffect(() => {
    if (!visible) return
    const bridge = getRemoteBrowserBridge()
    if (!bridge?.claimConnectionStatusHost) return
    return bridge.claimConnectionStatusHost()
  }, [visible])

  const stalled = status.offline || status.stalledMs > 0
  if (!stalled) return null

  const seconds = Math.floor(status.stalledMs / 1000)
  const fullText = status.offline ? t("offline") : t("stalled", { seconds })
  const shortText = status.offline
    ? t("offlineShort")
    : t("stalledShort", { seconds })

  return (
    <div
      role="status"
      data-berth-status-remote-connection
      className={cn(
        "flex h-5 shrink-0 items-center gap-1.5 rounded-full bg-amber-600/90 px-2 text-[11px] font-medium text-white tabular-nums",
        className
      )}
      title={fullText}
    >
      <WifiOff aria-hidden className="size-3 shrink-0" />
      <span className="max-md:hidden">{fullText}</span>
      <span className="hidden max-md:inline">{shortText}</span>
      <button
        type="button"
        onClick={() => getRemoteBrowserBridge()?.retryConnection?.()}
        className="cursor-pointer rounded-full bg-white/20 px-1.5 py-0.5 text-[10px] leading-none text-white transition-colors hover:bg-white/30"
      >
        {t("retry")}
      </button>
    </div>
  )
}
