"use client"

import { useCallback, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import { isLocalDesktop, openFileDialog } from "@/lib/platform"
import { openFolderInWorkspace } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { deviceNode } from "@/lib/devices"
import { getTransport } from "@/lib/transport"
import type { DirectoryEntry } from "@/lib/types"
import {
  DirectoryBrowserDialog,
  type BrowseDirectory,
} from "@/components/shared/directory-browser-dialog"
import {
  addProjectToDevice,
  joinRemotePath,
  listRemoteDirs,
} from "@/components/devices/device-actions"
import { useDeviceErrorText } from "@/components/devices/devices"
import { projectMemberOp } from "@/components/sidebar/untracked-checkouts"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

/** 把目录加到哪里；不给就是本机的新空间。 */
export interface AddProjectTarget {
  /** 0 为本机。 */
  device: number
  /** 加进这个空间（其中任一项目的 id，对方的为负）；不给就自成一个新空间。 */
  spaceFolderId?: number
  /** 弹窗标题：加到哪台设备、哪个空间。 */
  title: string
}

/** 经对方正在运行的 Berth 列目录：没有家目录的限制。 */
const listViaWindow = (device: number, path: string) =>
  getTransport().call<DirectoryEntry[]>(
    "list_directory_entries",
    { path },
    { device }
  )

/** 浏览对方目录：节点服务只列对方家目录之内，之外的经对方 Berth 列。 */
function browseDevice(device: number): BrowseDirectory {
  return async (path) => {
    const listed = await listRemoteDirs(device, path).catch(async (error) => {
      if (!path) throw error
      const entries = await listViaWindow(device, path)
      return { path, dirs: entries.map((entry) => entry.name) }
    })
    return {
      path: listed.path,
      entries: listed.dirs.map((name) => ({
        name,
        path: joinRemotePath(listed.path, name),
        hasChildren: true,
      })),
    }
  }
}

async function addProject(target: AddProjectTarget | null, path: string) {
  const device = target?.device ?? 0
  const space = target?.spaceFolderId
  if (space == null) {
    if (device === 0) await openFolderInWorkspace(path)
    else await addProjectToDevice(device, path)
    return
  }
  // 加入空间的接口不查目录在不在，手输的路径先列一次
  if (device !== 0) await listViaWindow(device, path)
  await projectMemberOp(space, "join", { path })
  if (device === 0)
    await useAppWorkspaceStore.getState().refreshProjectMembers(space)
  else void deviceNode(device).catch(() => null)
}

/**
 * 添加项目的唯一入口：选目录，加成新空间或加进已有空间。本机桌面弹系统目录选择框；
 * 远程浏览器与对方设备用应用内目录浏览器。
 */
export function useOpenFolderPicker() {
  const t = useTranslations("ProjectBoot.openFolder")
  const errorText = useDeviceErrorText()
  const [browserOpen, setBrowserOpen] = useState(false)
  const [target, setTarget] = useState<AddProjectTarget | null>(null)
  const [busy, setBusy] = useState(false)

  const openFolderPicker = useCallback(
    async (next?: AddProjectTarget) => {
      if (busy) return
      if (next?.device || !isLocalDesktop()) {
        setTarget(next ?? null)
        setBrowserOpen(true)
        return
      }
      try {
        const result = await openFileDialog({
          directory: true,
          multiple: false,
          title: next?.title,
        })
        const selected = Array.isArray(result) ? result[0] : result
        if (!selected) return
        setBusy(true)
        await addProject(next ?? null, selected)
      } catch (err) {
        toast.error(t("failed"), { description: toErrorMessage(err) })
      } finally {
        setBusy(false)
      }
    },
    [busy, t]
  )

  const device = target?.device ?? 0
  const browse = useMemo(
    () => (device ? browseDevice(device) : undefined),
    [device]
  )
  const browserDialog = (
    <DirectoryBrowserDialog
      open={browserOpen}
      onOpenChange={setBrowserOpen}
      title={target?.title}
      browse={browse}
      onSelect={async (path) => {
        try {
          await addProject(target, path)
        } catch (err) {
          throw new Error(errorText(toErrorMessage(err)))
        }
      }}
    />
  )

  return { openFolderPicker, browserDialog, busy }
}
