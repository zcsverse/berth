import { describe, expect, it, vi } from "vitest"
import type { Device, DeviceState } from "@/lib/devices"
import type { DeviceProjectMeta, SyncItemHeader } from "@/lib/transport"
import {
  SharedDeviceProjectOpenError,
  buildSharedDeviceProjects,
  computeDeviceProjectItemId,
  filterUnshownHubRemoteProjects,
  openSharedDeviceProject,
  parseMeshNodeId,
} from "./hub-device-projects"
import { shownDeviceFolders } from "@/components/conversations/sidebar/device-projects"

function makeDevice(id: number, name: string, nodeId: string): Device {
  return {
    id,
    name,
    target: `mesh://${nodeId}`,
    localDir: `/tmp/remote/${id}`,
    node: null,
    shown: [],
  }
}

function makeHeader(
  id: string,
  meta: DeviceProjectMeta,
  overrides?: Partial<SyncItemHeader<DeviceProjectMeta>>
): SyncItemHeader<DeviceProjectMeta> {
  return {
    kind: "device_project",
    id,
    revision: 1,
    seq: 1,
    meta,
    updated_at: meta.updatedAt,
    updated_by: meta.nodeId,
    deleted: false,
    ...overrides,
  }
}

describe("hub-device-projects", () => {
  it("解析 mesh://<node_id> 并忽略普通 SSH 目标", () => {
    expect(parseMeshNodeId("mesh://node-abc")).toBe("node-abc")
    expect(parseMeshNodeId("user@example.com")).toBeNull()
    expect(parseMeshNodeId("mesh://   ")).toBeNull()
  })

  it("跨端发现：关联设备在线态、保留同名不同 checkout 不合并、按在线与时间排序", () => {
    const devA = makeDevice(10, "Mac Studio", "node-a")
    const devB = makeDevice(11, "Linux Box", "node-b")
    const states: Record<number, DeviceState> = {
      10: { state: "online", message: null, keyMissing: false },
      11: { state: "offline", message: "timeout", keyMissing: false },
    }

    const headers = [
      makeHeader("node-b:hash1", {
        name: "berth",
        nodeId: "node-b",
        deviceName: "Linux Box",
        gitRemote: "github.com/zcsverse/berth",
        updatedAt: 2000,
      }),
      makeHeader("node-a:hash2", {
        name: "berth",
        nodeId: "node-a",
        deviceName: "Mac Studio",
        gitRemote: "github.com/zcsverse/berth",
        updatedAt: 1000,
      }),
      makeHeader("node-local:hash3", {
        name: "docs",
        nodeId: "node-local",
        deviceName: "This Laptop",
        gitRemote: null,
        updatedAt: 1500,
      }),
      makeHeader(
        "node-a:deleted",
        {
          name: "removed",
          nodeId: "node-a",
          deviceName: "Mac Studio",
          updatedAt: 3000,
        },
        { deleted: true }
      ),
    ]

    const list = buildSharedDeviceProjects(
      headers,
      [devA, devB],
      (d) => states[d.id],
      "node-local"
    )

    // 已删除项被过滤，同名不同 checkout 绝不合并。
    expect(list).toHaveLength(3)
    expect(list.map((p) => p.id)).toEqual([
      "node-local:hash3",
      "node-a:hash2",
      "node-b:hash1",
    ])

    const localItem = list[0]
    expect(localItem.isLocal).toBe(true)
    expect(localItem.online).toBe(true)
    expect(localItem.canOpen).toBe(true)
    expect(localItem.hasDuplicateName).toBe(false)

    const onlineRemote = list[1]
    expect(onlineRemote.deviceId).toBe(10)
    expect(onlineRemote.online).toBe(true)
    expect(onlineRemote.canOpen).toBe(true)
    expect(onlineRemote.hasDuplicateName).toBe(true)

    const offlineRemote = list[2]
    expect(offlineRemote.deviceId).toBe(11)
    expect(offlineRemote.online).toBe(false)
    expect(offlineRemote.canOpen).toBe(false)
    expect(offlineRemote.hasDuplicateName).toBe(true)
  })

  it("空间元数据 spaceName / isMain / pinned 正确解析且同在线态下置顶优先", () => {
    const devA = makeDevice(10, "Mac Studio", "node-a")
    const onlineState: DeviceState = {
      state: "online",
      message: null,
      keyMissing: false,
    }
    const headers = [
      makeHeader("node-a:normal", {
        name: "normal-repo",
        nodeId: "node-a",
        deviceName: "Mac Studio",
        spaceName: "Normal Space",
        isMain: true,
        pinned: false,
        updatedAt: 5000,
      }),
      makeHeader("node-a:pinned", {
        name: "pinned-repo",
        nodeId: "node-a",
        deviceName: "Mac Studio",
        spaceName: "Pinned Space",
        isMain: true,
        pinned: true,
        updatedAt: 1000,
      }),
    ]
    const list = buildSharedDeviceProjects(
      headers,
      [devA],
      () => onlineState,
      "node-local"
    )
    expect(list.map((p) => p.id)).toEqual(["node-a:pinned", "node-a:normal"])
    expect(list[0].spaceName).toBe("Pinned Space")
    expect(list[0].isMain).toBe(true)
    expect(list[0].pinned).toBe(true)
  })

  it("跨端打开：在线节点按需拉取路径并复用 connectDevice + showDeviceProject 直达原节点", async () => {
    const getItem = vi.fn().mockResolvedValue({
      item: {
        kind: "device_project",
        id: "node-a:hash2",
        revision: 2,
        seq: 5,
        meta: {
          name: "berth",
          nodeId: "node-a",
          deviceName: "Mac Studio",
          updatedAt: 1000,
        },
        body: { path: "/Users/me/work/berth", folderId: 7 },
        updated_at: 1000,
        updated_by: "node-a",
        deleted: false,
      },
      fromCache: true,
      notModified: true,
    })
    const connect = vi.fn()
    const showRemote = vi.fn().mockResolvedValue(["/Users/me/work/berth"])
    const onActivate = vi.fn()

    const opened = await openSharedDeviceProject(
      {
        id: "node-a:hash2",
        revision: 2,
        seq: 5,
        name: "berth",
        nodeId: "node-a",
        deviceName: "Mac Studio",
        gitRemote: "github.com/zcsverse/berth",
        spaceName: "Berth",
        isMain: true,
        pinned: false,
        updatedAt: 1000,
        isLocal: false,
        deviceId: 10,
        needsDeviceSync: false,
        online: true,
        canOpen: true,
        hasDuplicateName: true,
      },
      { getItem, connect, showRemote, onActivate }
    )

    expect(getItem).toHaveBeenCalledWith("device_project", "node-a:hash2")
    expect(connect).toHaveBeenCalledWith(10)
    expect(showRemote).toHaveBeenCalledWith(10, "/Users/me/work/berth", true)
    expect(onActivate).toHaveBeenCalledWith({
      deviceId: 10,
      path: "/Users/me/work/berth",
    })
    expect(opened).toEqual({
      deviceId: 10,
      path: "/Users/me/work/berth",
      fromCache: true,
      notModified: true,
    })
  })

  it("跨端打开：节点离线或未找到时明确拒绝，绝不静默转向其他节点", async () => {
    const getItem = vi.fn()
    const connect = vi.fn()
    const showRemote = vi.fn()

    await expect(
      openSharedDeviceProject(
        {
          id: "node-b:hash1",
          revision: 1,
          seq: 1,
          name: "berth",
          nodeId: "node-b",
          deviceName: "Linux Box",
          gitRemote: "github.com/zcsverse/berth",
          spaceName: "Berth",
          isMain: true,
          pinned: false,
          updatedAt: 2000,
          isLocal: false,
          deviceId: 11,
          needsDeviceSync: false,
          online: false,
          canOpen: false,
          hasDuplicateName: true,
        },
        { getItem, connect, showRemote }
      )
    ).rejects.toMatchObject({
      name: "SharedDeviceProjectOpenError",
      code: "device_offline",
    } satisfies Partial<SharedDeviceProjectOpenError>)

    // 尚未同步到本地设备表的同网新节点：先自动触发 syncPeers + fetchDevices，仍不存在时明确拒绝。
    const syncPeersEmpty = vi.fn().mockResolvedValue({
      added: 0,
      updated: 0,
      peers: [],
    })
    const fetchDevicesEmpty = vi.fn().mockResolvedValue([])
    await expect(
      openSharedDeviceProject(
        {
          id: "node-c:hash9",
          revision: 1,
          seq: 2,
          name: "berth",
          nodeId: "node-c",
          deviceName: "Unknown Box",
          gitRemote: null,
          spaceName: null,
          isMain: true,
          pinned: false,
          updatedAt: 2000,
          isLocal: false,
          deviceId: null,
          needsDeviceSync: true,
          online: false,
          canOpen: true,
          hasDuplicateName: false,
        },
        {
          getItem,
          connect,
          showRemote,
          syncPeers: syncPeersEmpty,
          fetchDevices: fetchDevicesEmpty,
          notifyDevices: vi.fn(),
        }
      )
    ).rejects.toMatchObject({
      code: "device_not_found",
    })
    expect(syncPeersEmpty).toHaveBeenCalledTimes(1)

    expect(getItem).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
    expect(showRemote).not.toHaveBeenCalled()
  })

  it("跨端打开：同 Hub 新设备尚未进入本地设备列表时自动 meshSync 发现并直达原节点", async () => {
    const syncPeers = vi.fn().mockResolvedValue({
      added: 1,
      updated: 0,
      peers: [
        {
          node_id: "node-new",
          name: "New Mac",
          os: "macos",
          arch: "aarch64",
          version: "0.42.0",
          online: true,
          last_seen: 1700000000,
          relay_url: "https://relay.example.com",
        },
      ],
    })
    const fetchDevices = vi
      .fn()
      .mockResolvedValue([makeDevice(25, "New Mac", "node-new")])
    const notifyDevices = vi.fn()
    const getItem = vi.fn().mockResolvedValue({
      item: {
        kind: "device_project",
        id: "node-new:h1",
        revision: 1,
        seq: 9,
        meta: {
          name: "new-proj",
          nodeId: "node-new",
          deviceName: "New Mac",
          updatedAt: 1000,
        },
        body: { path: "/Users/me/new-proj" },
        updated_at: 1000,
        updated_by: "node-new",
        deleted: false,
      },
      fromCache: false,
      notModified: false,
    })
    const connect = vi.fn()
    const showRemote = vi.fn().mockResolvedValue(["/Users/me/new-proj"])
    const onActivate = vi.fn()

    const opened = await openSharedDeviceProject(
      {
        id: "node-new:h1",
        revision: 1,
        seq: 9,
        name: "new-proj",
        nodeId: "node-new",
        deviceName: "New Mac",
        gitRemote: null,
        spaceName: "New Space",
        isMain: true,
        pinned: false,
        updatedAt: 1000,
        isLocal: false,
        deviceId: null,
        needsDeviceSync: true,
        online: false,
        canOpen: true,
        hasDuplicateName: false,
      },
      {
        syncPeers,
        fetchDevices,
        notifyDevices,
        getItem,
        connect,
        showRemote,
        onActivate,
      }
    )

    expect(syncPeers).toHaveBeenCalledTimes(1)
    expect(notifyDevices).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledWith(25)
    expect(showRemote).toHaveBeenCalledWith(25, "/Users/me/new-proj", true)
    expect(onActivate).toHaveBeenCalledWith({
      deviceId: 25,
      path: "/Users/me/new-proj",
    })
    expect(opened.deviceId).toBe(25)
  })

  it("R15：同设备两个同名不同路径 checkout 按实例 ID 排重，第一个已展示时第二个仍可见", async () => {
    const id1 = await computeDeviceProjectItemId(
      "node-a",
      "/work/team1/backend"
    )
    const id2 = await computeDeviceProjectItemId(
      "node-a",
      "/work/team2/backend"
    )
    expect(id1).not.toBe(id2)

    const base = {
      revision: 1,
      seq: 1,
      name: "backend",
      nodeId: "node-a",
      deviceName: "Mac Studio",
      gitRemote: null,
      spaceName: "backend",
      isMain: true,
      pinned: false,
      updatedAt: 1000,
      isLocal: false,
      deviceId: 10,
      needsDeviceSync: false,
      online: true,
      canOpen: true,
      hasDuplicateName: true,
    }
    const visible = filterUnshownHubRemoteProjects(
      [
        { ...base, id: id1 },
        { ...base, id: id2, seq: 2 },
      ],
      new Set([id1])
    )
    expect(visible.map((p) => p.id)).toEqual([id2])
  })

  it("O02：shown 仅包含 worktree 路径时，仍能拉起所属主项目与该 worktree 成员", () => {
    const mainFolder = {
      id: 1,
      name: "berth",
      path: "/work/berth",
      project_id: 10,
      project: {
        id: 10,
        name: "Berth",
        main_folder_id: 1,
        pinned_at: null,
      },
      is_open: true,
      git_branch: "main",
      last_opened_at: "2026-12-13T00:00:00Z",
      kind: "workspace" as const,
      role: "main" as const,
      alias: null,
      hidden: false,
    }
    const worktreeFolder = {
      ...mainFolder,
      id: 2,
      name: "berth-wt",
      path: "/work/berth-wt",
      git_branch: "feat/hub",
      role: "worktree" as const,
    }
    const result = shownDeviceFolders(
      10,
      {
        version: "0.42.0",
        hostname: "mac",
        projects: [mainFolder, worktreeFolder] as never,
      } as never,
      ["/work/berth-wt"]
    )
    expect(result.map((f) => f.path)).toEqual(["/work/berth", "/work/berth-wt"])
  })
})
