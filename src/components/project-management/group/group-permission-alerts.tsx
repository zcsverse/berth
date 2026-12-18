"use client"

import { useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { useShallow } from "zustand/react/shallow"
import {
  listPendingAsks,
  PROJECT_GROUP,
  type PendingAsk,
} from "@/lib/agent/berth-group"
import { onDataChanged, spaceTopic } from "@/lib/data-watch"
import { showProjectHome } from "@/lib/workspace/project-home"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useGroupWorkspaceStore } from "@/stores/group-workspace-store"
import { useTabStore } from "@/stores/tab-store"

/** `folderId\u0000群\u0000seq` → 告警 id：同一请求只提醒一次（用户关掉了也不再提），应答后撤掉。 */
const shown = new Map<string, string>()

/** 切到该项目的群页并打开这条审批所在的群（私聊账本经专家打开）。 */
function openAsk(folderId: number, ask: PendingAsk) {
  useTabStore.getState().activateFolderWorkspace(folderId)
  const store = useGroupWorkspaceStore.getState()
  store.selectGroup(folderId, ask.dm ? PROJECT_GROUP : ask.group)
  store.setFocusedMember(ask.dm)
  showProjectHome()
}

/** 按一个项目这次读到的待审批同步状态栏告警：新的提醒，没了的撤掉。 */
export function syncAskAlerts(
  folderId: number,
  asks: readonly PendingAsk[],
  describe: (ask: PendingAsk) => { message: string; open: string }
) {
  const prefix = `${folderId}\u0000`
  const current = new Set<string>()
  const ui = useAppUiStore.getState()
  for (const ask of asks) {
    const key = `${prefix}${ask.group}\u0000${ask.seq}`
    current.add(key)
    if (shown.has(key)) continue
    const { message, open } = describe(ask)
    shown.set(
      key,
      ui.pushAlert("warning", message, ask.text ?? undefined, [
        { label: open, run: () => openAsk(folderId, ask) },
      ])
    )
  }
  for (const [key, id] of shown) {
    if (key.startsWith(prefix) && !current.has(key)) {
      ui.dismissAlert(id)
      shown.delete(key)
    }
  }
}

/** 一个项目：先读一次（后端据此登记空间目录的推送），之后空间目录有写入就重读；同一时刻只一个读在途。 */
function watchAsks(
  folderId: number,
  describe: (ask: PendingAsk) => { message: string; open: string }
) {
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
      const response = await listPendingAsks(folderId).catch(() => null)
      if (alive && response?.ok)
        syncAskAlerts(folderId, response.result.asks, describe)
    } while (alive && again)
    loading = false
  }
  void read()
  const stop = onDataChanged(spaceTopic(folderId), () => void read())
  return () => {
    alive = false
    stop()
  }
}

/** 群成员停在审批上时，在任何页面的状态栏告警里提醒；每个项目只看主成员（同一空间）。 */
export function GroupPermissionAlerts() {
  const t = useTranslations("BerthTasks.group.permission")
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  })
  const ids = useAppWorkspaceStore(
    useShallow((state) => [
      ...new Set(
        state.folders.map(
          (folder) => folder.project?.main_folder_id ?? folder.id
        )
      ),
    ])
  )
  const key = ids.join(",")
  const watchersRef = useRef<Map<number, () => void>>(new Map())

  useEffect(() => {
    const watchers = watchersRef.current
    const nextIds = new Set(key.split(",").filter(Boolean).map(Number))

    // 仅清理被移除的 folderId 订阅
    for (const [folderId, stop] of watchers) {
      if (!nextIds.has(folderId)) {
        stop()
        watchers.delete(folderId)
      }
    }

    // 仅为新增的 folderId 启动 watchAsks + listPendingAsks
    for (const folderId of nextIds) {
      if (watchers.has(folderId)) continue
      const stop = watchAsks(folderId, (ask) => {
        const folder = useAppWorkspaceStore
          .getState()
          .allFolders.find((item) => item.id === folderId)
        return {
          message: tRef.current("waiting", {
            member: ask.member,
            project: folder?.project?.name ?? folder?.name ?? "",
          }),
          open: tRef.current("open"),
        }
      })
      watchers.set(folderId, stop)
    }
  }, [key])

  // 组件卸载时统一清理全部订阅
  useEffect(() => {
    const watchers = watchersRef.current
    return () => {
      for (const stop of watchers.values()) {
        stop()
      }
      watchers.clear()
    }
  }, [])
  return null
}
