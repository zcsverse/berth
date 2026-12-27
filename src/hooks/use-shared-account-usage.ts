import { useEffect, useState } from "react"
import {
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
} from "@/lib/transport"
import { readSharedAccountUsage, type SharedUsage } from "@/lib/transport/usage"

/** 组网里各账号的额度，Hub 上有更新就重读。 */
export function useSharedAccountUsage(): SharedUsage[] {
  const [shared, setShared] = useState<SharedUsage[]>([])
  useEffect(() => {
    let alive = true
    const load = () =>
      void readSharedAccountUsage()
        .then((rows) => {
          if (alive && Array.isArray(rows)) setShared(rows)
        })
        .catch(() => {})
    load()
    const unsubs: (() => void)[] = []
    for (const subscription of [
      subscribeHubSyncChanges((header) => {
        if (header.kind === "account_usage") load()
      }),
      subscribeHubSyncCatalogSynced(load),
    ])
      void subscription
        .then((off) => (alive ? unsubs.push(off) : off()))
        .catch(() => {})
    return () => {
      alive = false
      unsubs.forEach((off) => off())
    }
  }, [])
  return shared
}
