"use client"

import {
  getHomeDirectory,
  listDirectoryEntries,
  openFolderInWorkspace,
} from "@/lib/api"
import { openFileDialog } from "@/lib/platform"
import { isRemoteBrowser } from "@/lib/transport/detect"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  deviceNode,
  deviceRequest,
  ensureSshKey,
  notifyDevicesChanged,
  showDeviceProject,
  useDevicesPanelStore,
  useDeviceSnapshotStore,
  type Device,
} from "@/lib/devices"
import { DEVICES_TAB_ID } from "@/lib/files/file-workspace-tab"
import { createAndOpenPrimaryTerminal } from "@/lib/terminal/create-and-open-primary-terminal"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

/** 在中心阅读区打开（或激活）单实例多机设备面板，并定位到指定设备。 */
export function openDevicesOverviewTab(
  deviceId?: number,
  title = "Devices"
): void {
  if (deviceId != null) {
    useDevicesPanelStore.setState({ selected: deviceId })
  }
  const fileStore = useWorkspaceFileStore.getState()
  if (!fileStore.fileTabs.some((tab) => tab.id === DEVICES_TAB_ID)) {
    fileStore.insertFileTab({
      id: DEVICES_TAB_ID,
      folderId: null,
      kind: "devices",
      lifetime: "global",
      title,
      description: title,
      path: null,
      readonly: true,
      loading: false,
      saveState: "idle",
      saveError: null,
    })
  }
  fileStore.setActiveFileTabId(DEVICES_TAB_ID)
  useWorkspaceLayoutStore.getState().selectWorkspaceTab({
    kind: "file",
    id: DEVICES_TAB_ID,
    type: "devices",
  })
}

async function openHostTerminal(
  title: string,
  executable: string,
  args: string[],
  cwd?: string
) {
  await createAndOpenPrimaryTerminal({
    cwd: cwd ?? (await getHomeDirectory()),
    title,
    executable,
    args,
    folderId: null,
  })
}

function findDevice(id: number): Device {
  const device = useDeviceSnapshotStore
    .getState()
    .devices.find((item) => item.id === id)
  if (!device) throw new Error(`Device ${id} not found`)
  return device
}

/** 打开对应设备的终端（本机 id=0 开本地 shell，远端开 SSH 终端）。 */
export async function openDeviceTerminal(deviceId: number): Promise<void> {
  if (deviceId === 0) {
    const local = useDeviceSnapshotStore.getState().local
    await createAndOpenPrimaryTerminal({
      cwd: await getHomeDirectory(),
      title: local?.host || "localhost",
      folderId: null,
    })
    return
  }
  const device = findDevice(deviceId)
  await openHostTerminal(
    device.name,
    "ssh",
    ["--", device.target],
    device.localDir
  )
}

/** 生成/读取本机公钥并打开终端执行 ssh-copy-id。 */
export async function setupDeviceSshKey(
  target: string,
  title?: string
): Promise<void> {
  const { publicKey } = await ensureSshKey()
  await openHostTerminal(title || target, "ssh-copy-id", [
    "-i",
    publicKey,
    target,
  ])
}

/** 给设备添加工作项目（本机桌面端无路径时弹目录选择器；远程浏览器或指定路径直接打开；远端经 project_add 注册）。 */
export async function addProjectToDevice(
  deviceId: number,
  targetPath?: string
): Promise<boolean> {
  if (deviceId === 0) {
    let resolved = targetPath?.trim()
    if (!resolved) {
      if (isRemoteBrowser()) return false
      const picked = await openFileDialog({ directory: true, multiple: false })
      const path = Array.isArray(picked) ? picked[0] : picked
      if (!path) return false
      resolved = path
    }
    await openFolderInWorkspace(resolved)
    await useAppWorkspaceStore.getState().fetchFolders()
    return true
  }
  const trimmed = targetPath?.trim()
  if (!trimmed) return false
  const reply = await deviceRequest<unknown>(deviceId, {
    op: "project_add",
    path: trimmed,
  })
  if ("error" in reply) {
    throw new Error(reply.error.message)
  }
  await showDeviceProject(deviceId, trimmed, true).catch(() => null)
  notifyDevicesChanged()
  void deviceNode(deviceId).catch(() => null)
  return true
}

/** 浏览指定设备目录（含本机 id=0 与远端节点设备；传空默认从家目录开始）。 */
export async function listRemoteDirs(
  deviceId: number,
  path?: string | null
): Promise<{ path: string; dirs: string[] }> {
  if (deviceId === 0) {
    const dir = path && path.trim() ? path.trim() : await getHomeDirectory()
    const entries = await listDirectoryEntries(dir)
    return { path: dir, dirs: entries.map((entry) => entry.name) }
  }
  const reply = await deviceRequest<{ path: string; dirs: string[] }>(
    deviceId,
    {
      op: "dirs",
      path: path && path.trim() ? path.trim() : null,
    }
  )
  if ("error" in reply) {
    throw new Error(reply.error.message)
  }
  return reply.result
}
