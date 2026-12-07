"use client"

import { useEffect } from "react"
import {
  evaluateProviderAlerts,
  sendDesktopNotification,
} from "@/lib/model-provider"
import { isLocalDesktop } from "@/lib/platform"

const INITIAL_DELAY_MS = 5_000
const POLL_INTERVAL_MS = 30 * 60 * 1000

/**
 * 后台本地订阅与配额提醒检查器（绝不发任何外部网络请求）。
 * 启动延迟 5s 检查一次，之后每 30 分钟检查一次，仅在桌面端对新触发的未去重事件发 OS 通知。
 */
export function ProviderAlertWatcher() {
  useEffect(() => {
    if (!isLocalDesktop()) return
    let cancelled = false

    const runCheck = async () => {
      try {
        const snapshot = await evaluateProviderAlerts(true)
        if (cancelled || snapshot.newlyTriggered.length === 0) return
        for (const item of snapshot.newlyTriggered) {
          await sendDesktopNotification(item.title, item.body).catch(() => {})
        }
      } catch {
        // 静默忽略，不打扰主流程
      }
    }

    const initialTimer = window.setTimeout(() => {
      void runCheck()
    }, INITIAL_DELAY_MS)
    const interval = window.setInterval(() => {
      void runCheck()
    }, POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      window.clearTimeout(initialTimer)
      window.clearInterval(interval)
    }
  }, [])

  return null
}
