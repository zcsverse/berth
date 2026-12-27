"use client"

import { CloudOff, HardDrive } from "lucide-react"
import { useTranslations } from "next-intl"

/** 列表里的例外标记：默认都在 Hub，只标没同步成的（悬停看原因）和只在本机的。 */
export function SyncMark({
  problem,
  localOnly,
}: {
  problem?: string | null
  localOnly?: boolean
}) {
  const t = useTranslations("HubSyncMark")
  if (!problem && !localOnly) return null
  const label = problem ? t("notSynced", { reason: problem }) : t("localOnly")
  const Icon = problem ? CloudOff : HardDrive
  return (
    <span role="img" aria-label={label} title={label} className="shrink-0">
      <Icon
        className={
          problem
            ? "h-3.5 w-3.5 text-amber-500"
            : "h-3.5 w-3.5 text-muted-foreground"
        }
      />
    </span>
  )
}
