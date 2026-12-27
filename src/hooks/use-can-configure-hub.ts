import { useEffect, useRef, useState } from "react"
import {
  hubSyncStatus,
  subscribeHubSyncStatus,
  type HubSyncStatus,
} from "@/lib/transport"

/**
 * 本机能不能改组网共享的配置：没入网、或是管理设备时能改。
 * 角色变了（不含第一次读到）时调 `onChange`。
 */
export function useCanConfigureHub(onChange?: () => void): boolean {
  const [canConfigure, setCanConfigure] = useState(true)
  const changed = useRef(onChange)
  useEffect(() => {
    changed.current = onChange
  }, [onChange])
  useEffect(() => {
    let alive = true
    let unsub: (() => void) | null = null
    let known: boolean | null = null
    const apply = (status: HubSyncStatus | null | undefined) => {
      if (!alive) return
      const next = status?.canConfigure !== false
      if (known !== null && known !== next) changed.current?.()
      known = next
      setCanConfigure(next)
    }
    void subscribeHubSyncStatus(apply)
      .then((off) => {
        if (alive) unsub = off
        else off()
      })
      .catch(() => {})
    void hubSyncStatus()
      .then(apply)
      .catch(() => {})
    return () => {
      alive = false
      unsub?.()
    }
  }, [])
  return canConfigure
}
