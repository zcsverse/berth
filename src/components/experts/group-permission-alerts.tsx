"use client"

import { useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import {
  listGlobalAsks,
  listGlobalThreads,
  type PendingAsk,
} from "@/lib/agent/berth-group"
import { GLOBAL_THREADS_TOPIC, onDataChanged } from "@/lib/data-watch"
import { useAppUiStore } from "@/stores/app-ui-store"
import { openThreadTab } from "./thread-workspace-tabs"

/** 告警 id 的前缀，后面是 `线程\u0000seq`：同一请求只有一条。 */
const ALERT_PREFIX = "group-ask:"

/** 打开这条审批所在的对话。 */
async function openAsk(ask: PendingAsk) {
  const response = await listGlobalThreads()
  const thread = response.ok
    ? response.result.threads.find((item) => item.name === ask.group)
    : undefined
  openThreadTab(ask.group, thread?.title || ask.member)
}

/** 按这次读到的待审批同步告警：新的提醒，没了的撤掉；处理完之前一直在。 */
export function syncAskAlerts(
  asks: readonly PendingAsk[],
  describe: (ask: PendingAsk) => { message: string; open: string }
) {
  useAppUiStore.getState().syncPendingAlerts(
    ALERT_PREFIX,
    asks.map((ask) => {
      const { message, open } = describe(ask)
      return {
        id: `${ALERT_PREFIX}${ask.group}\u0000${ask.seq}`,
        level: "warning",
        message,
        detail: ask.text ?? undefined,
        actions: [{ label: open, run: () => void openAsk(ask) }],
      }
    })
  )
}

/** 专家停在审批上时，在任何页面的告警里提醒。全局线程有写入就重读，同一时刻只一个读在途。 */
export function GroupPermissionAlerts() {
  const t = useTranslations("BerthTasks.group.permission")
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  })
  useEffect(() => {
    let alive = true
    let loading = false
    let again = false
    const read = async () => {
      if (loading) {
        again = true
        return
      }
      loading = true
      do {
        again = false
        const response = await listGlobalAsks()
        if (alive && response.ok)
          syncAskAlerts(response.result.asks, (ask) => ({
            message: tRef.current("waiting", { member: ask.member }),
            open: tRef.current("open"),
          }))
      } while (alive && again)
      loading = false
    }
    void read()
    const stop = onDataChanged(GLOBAL_THREADS_TOPIC, () => void read())
    return () => {
      alive = false
      stop()
    }
  }, [])
  return null
}
