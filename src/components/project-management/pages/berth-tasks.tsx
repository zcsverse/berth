"use client"

import { useEffect, useState } from "react"
import { BerthTasksConsole } from "@/components/project-management/berth-tasks/berth-tasks-console"
import { hubSyncStatus, subscribeHubSyncStatus } from "@/lib/transport"
import type { ProjectPageProps } from "./types"

/** 任务视图：始终保留本机任务/提醒/归档入口；接入 Hub 后在顶栏追加「Hub 共享」来源切换。 */
export function BerthTasksPage({
  folderId,
  selectedAgent,
  visible,
  active,
}: ProjectPageProps) {
  const [hubConfigured, setHubConfigured] = useState(false)

  useEffect(() => {
    let mounted = true
    let unsub: (() => void) | null = null
    void (async () => {
      try {
        const status = await hubSyncStatus()
        if (mounted) {
          setHubConfigured(status.configured)
        }
        const off = await subscribeHubSyncStatus((next) => {
          if (!mounted) return
          setHubConfigured(next.configured)
        })
        if (mounted) {
          unsub = off
        } else {
          off()
        }
      } catch {
        // 单机或测试环境忽略。
      }
    })()
    return () => {
      mounted = false
      unsub?.()
    }
  }, [])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <BerthTasksConsole
        folderId={folderId}
        selectedAgent={selectedAgent}
        className="h-full min-h-0"
        surfaceActive={visible && active}
        hubConfigured={hubConfigured}
      />
    </div>
  )
}
export default BerthTasksPage
