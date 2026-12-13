"use client"

import {
  getHomeDirectory,
  listDirectoryEntries,
  openFolderInWorkspace,
} from "@/lib/api"
import { openFileDialog } from "@/lib/platform"
import { getTransport } from "@/lib/transport"
import { isRemoteBrowser } from "@/lib/transport/detect"
import type { AppUpdateState } from "@/lib/updater"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  deviceNode,
  deviceRequest,
  ensureSshKey,
  notifyDevicesChanged,
  selfUpdateDevice,
  showDeviceProject,
  useDevicesPanelStore,
  useDeviceSnapshotStore,
  type Device,
} from "@/lib/devices"
import { DEVICES_TAB_ID } from "@/lib/files/file-workspace-tab"
import { devicePath } from "@/lib/transport/device"
import { createAndOpenPrimaryTerminal } from "@/lib/terminal/create-and-open-primary-terminal"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { useAppUiStore } from "@/stores/app-ui-store"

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
  // 被「空间」首页盖着时让位
  useAppUiStore.setState({ projectHomeOver: null })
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

/**
 * 打开对应设备的终端：本机 id=0 开本地 shell；节点设备（含组网 `mesh://`，ssh 连不了）经节点隧道
 * 在对方家目录开终端；其余开 SSH 终端。
 */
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
  if (device.node) {
    // 旧版节点在没有 HOME 的服务进程里取不到家目录：从根目录开
    const home = await listRemoteDirs(deviceId).then(
      (reply) => reply.path,
      () => "/"
    )
    await createAndOpenPrimaryTerminal({
      cwd: devicePath(deviceId, home),
      title: device.name,
      folderId: null,
    })
    return
  }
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

/** 远端桌面端下载安装的上限。 */
const APP_UPDATE_TIMEOUT_MS = 15 * 60_000

/**
 * 升级一台远端设备，返回结果文字（新版本号或命令输出），已是最新返回 `null`。对方有 App 更新器（桌面端）就经隧道走它自己的
 * 下载安装并重启；没有（无头宿主不认识 `app_update_state`）就让节点执行 `berth self-update`。
 */
export async function upgradeDevice(deviceId: number): Promise<string | null> {
  const transport = getTransport()
  const options = { device: deviceId }
  const desktop = await transport
    .call<AppUpdateState>("app_update_state", {}, options)
    .then(
      () => true,
      () => false
    )
  if (!desktop) {
    const { output } = await selfUpdateDevice(deviceId)
    return output
  }
  let state = await transport.call<AppUpdateState>(
    "perform_app_update",
    {},
    options
  )
  const deadline = Date.now() + APP_UPDATE_TIMEOUT_MS
  while (state.status === "downloading" || state.status === "installing") {
    if (Date.now() > deadline) throw new Error("device.timeout")
    await new Promise((resolve) => setTimeout(resolve, 2000))
    state = await transport.call<AppUpdateState>(
      "app_update_state",
      {},
      options
    )
  }
  if (state.status === "error") {
    // 没有新版本也报 error：视为已是最新
    if (/no update available/i.test(state.error ?? "")) return null
    throw new Error(state.error || "update failed")
  }
  if (state.status === "ready_to_restart") {
    // 对方重启后连接断开，回复可能收不到
    await transport.call("restart_app", {}, options).catch(() => {})
  }
  return state.version ? `v${state.version}` : state.status
}
