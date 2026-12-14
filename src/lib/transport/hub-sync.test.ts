import { beforeEach, describe, expect, it, vi } from "vitest"

const mockCall = vi.fn()
const mockSubscribe = vi.fn()

vi.mock("./index", () => ({
  getTransport: () => ({
    call: mockCall,
    subscribe: mockSubscribe,
    isDesktop: () => true,
  }),
}))

import {
  HUB_SYNC_CATALOG_SYNCED_EVENT,
  HUB_SYNC_CHANGE_EVENT,
  HUB_SYNC_STATUS_EVENT,
  canWriteHubSync,
  getHubSessionKey,
  hubSyncApplyAsset,
  hubSyncDeleteItem,
  hubSyncGetItem,
  hubSyncImportLocalAssets,
  hubSyncList,
  hubSyncListLocalAssets,
  hubSyncPublishAsset,
  hubSyncPutItem,
  hubSyncRefresh,
  hubSyncStatus,
  isHubSyncConflict,
  isHubSyncNotConfiguredError,
  isHubSyncOfflineError,
  mergeCatalogSnapshotMonotonic,
  mergeSyncHeaderMonotonic,
  parseHubSyncError,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
  type HubSyncStatus,
  type HubSyncWriteResult,
} from "./hub-sync"

describe("hub-sync transport facade", () => {
  beforeEach(() => {
    mockCall.mockReset()
    mockSubscribe.mockReset()
  })

  it("先只读盘点，确认时携带相同清单指纹", async () => {
    await hubSyncImportLocalAssets()
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_import_local_assets", {
      dryRun: true,
      preview: null,
    })
    await hubSyncImportLocalAssets("digest")
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_import_local_assets", {
      dryRun: false,
      preview: "digest",
    })
  })

  it("调用核心同步命令并传递规范 camelCase 参数", async () => {
    const status: HubSyncStatus = {
      configured: true,
      online: true,
      readonly: false,
      lastSeq: 12,
      catalogCount: 4,
      cachedBodyCount: 2,
      cachedBodyBytes: 1024,
      hubUrl: "https://hub.example.com",
      nodeId: "node-a",
      lastError: null,
    }
    mockCall.mockResolvedValueOnce(status)
    await expect(hubSyncStatus()).resolves.toEqual(status)
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_status")

    mockCall.mockResolvedValueOnce([])
    await hubSyncList("task")
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_list", { kind: "task" })

    mockCall.mockResolvedValueOnce([])
    await hubSyncList("knowledge", "  note text  ")
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_list", {
      kind: "knowledge",
      query: "note text",
    })

    mockCall.mockResolvedValueOnce([])
    await hubSyncList()
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_list", { kind: null })

    mockCall.mockResolvedValueOnce({
      item: null,
      fromCache: false,
      notModified: false,
    })
    await hubSyncGetItem("knowledge", "note-1")
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_get_item", {
      kind: "knowledge",
      id: "note-1",
    })

    mockCall.mockResolvedValueOnce({
      status: "applied",
      header: {
        kind: "task",
        id: "t1",
        revision: 1,
        seq: 13,
        meta: { title: "新任务" },
        updated_at: 1700000000000,
        updated_by: "node-a",
        deleted: false,
      },
    })
    await hubSyncPutItem({
      kind: "task",
      id: "t1",
      baseRev: 0,
      meta: { title: "新任务" },
      body: { detail: "正文" },
    })
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_put_item", {
      kind: "task",
      id: "t1",
      baseRev: 0,
      meta: { title: "新任务" },
      body: { detail: "正文" },
    })

    mockCall.mockResolvedValueOnce({
      status: "applied",
      header: {
        kind: "task",
        id: "t1",
        revision: 2,
        seq: 14,
        meta: { title: "新任务" },
        updated_at: 1700000001000,
        updated_by: "node-a",
        deleted: true,
      },
    })
    await hubSyncDeleteItem({ kind: "task", id: "t1", baseRev: 1 })
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_delete_item", {
      kind: "task",
      id: "t1",
      baseRev: 1,
    })

    mockCall.mockResolvedValueOnce(status)
    await hubSyncRefresh()
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_refresh")

    mockCall.mockResolvedValueOnce({ experts: [], prompts: [], skills: [] })
    await hubSyncListLocalAssets()
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_list_local_assets")

    mockCall.mockResolvedValueOnce({
      writeResult: {
        status: "applied",
        header: {
          kind: "expert",
          id: "reviewer",
          revision: 1,
          seq: 15,
          meta: { name: "Reviewer" },
          updated_at: 1700000002000,
          updated_by: "node-a",
          deleted: false,
        },
      },
      bundledSkillsPublished: ["code-review"],
      bundledSkillsSkipped: [],
    })
    await hubSyncPublishAsset({
      assetKind: "expert",
      id: "reviewer",
      baseRev: 0,
      includeSkills: false,
    })
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_publish_asset", {
      assetKind: "expert",
      id: "reviewer",
      baseRev: 0,
      includeSkills: false,
    })

    mockCall.mockResolvedValueOnce({
      assetKind: "prompt",
      id: "collab-lead",
      writtenFiles: ["prompts/collab-lead.md"],
      appliedSkills: [],
      skippedSkills: [],
    })
    await hubSyncApplyAsset({
      assetKind: "prompt",
      id: "collab-lead",
    })
    expect(mockCall).toHaveBeenLastCalledWith("hub_sync_apply_asset", {
      assetKind: "prompt",
      id: "collab-lead",
      includeSkills: true,
    })
  })

  it("订阅三类轻量同步事件并透传取消函数", async () => {
    const unsub1 = vi.fn()
    const unsub2 = vi.fn()
    const unsub3 = vi.fn()
    mockSubscribe
      .mockResolvedValueOnce(unsub1)
      .mockResolvedValueOnce(unsub2)
      .mockResolvedValueOnce(unsub3)

    const onChange = vi.fn()
    const onSynced = vi.fn()
    const onStatus = vi.fn()

    const off1 = await subscribeHubSyncChanges(onChange)
    const off2 = await subscribeHubSyncCatalogSynced(onSynced)
    const off3 = await subscribeHubSyncStatus(onStatus)

    expect(mockSubscribe).toHaveBeenNthCalledWith(
      1,
      HUB_SYNC_CHANGE_EVENT,
      onChange
    )
    expect(mockSubscribe).toHaveBeenNthCalledWith(
      2,
      HUB_SYNC_CATALOG_SYNCED_EVENT,
      onSynced
    )
    expect(mockSubscribe).toHaveBeenNthCalledWith(
      3,
      HUB_SYNC_STATUS_EVENT,
      onStatus
    )

    off1()
    off2()
    off3()
    expect(unsub1).toHaveBeenCalledTimes(1)
    expect(unsub2).toHaveBeenCalledTimes(1)
    expect(unsub3).toHaveBeenCalledTimes(1)
  })

  it("准确判定冲突态、可写态与离线只读错误", () => {
    const conflictResult: HubSyncWriteResult = {
      status: "conflict",
      conflict: {
        current_rev: 4,
        current_meta: { title: "远端版本" },
        deleted: false,
      },
    }
    expect(isHubSyncConflict(conflictResult)).toBe(true)

    const appliedResult: HubSyncWriteResult = {
      status: "applied",
      header: {
        kind: "task",
        id: "t1",
        revision: 5,
        seq: 20,
        meta: {},
        updated_at: 1700000000000,
        updated_by: "node-a",
        deleted: false,
      },
    }
    expect(isHubSyncConflict(appliedResult)).toBe(false)

    expect(canWriteHubSync(null)).toBe(false)
    expect(
      canWriteHubSync({
        configured: false,
        online: false,
        readonly: true,
        lastSeq: 0,
        catalogCount: 0,
        cachedBodyCount: 0,
        cachedBodyBytes: 0,
        hubUrl: null,
        nodeId: null,
        lastError: null,
      })
    ).toBe(false)
    expect(
      canWriteHubSync({
        configured: true,
        online: false,
        readonly: true,
        lastSeq: 5,
        catalogCount: 2,
        cachedBodyCount: 1,
        cachedBodyBytes: 256,
        hubUrl: "https://hub.example.com",
        nodeId: "node-a",
        lastError: "timeout",
      })
    ).toBe(false)
    expect(
      canWriteHubSync({
        configured: true,
        online: true,
        readonly: false,
        lastSeq: 5,
        catalogCount: 2,
        cachedBodyCount: 1,
        cachedBodyBytes: 256,
        hubUrl: "https://hub.example.com",
        nodeId: "node-a",
        lastError: null,
      })
    ).toBe(true)

    // 对象形式结构化错误
    expect(
      isHubSyncOfflineError({
        code: "offline_readonly",
        message: "Hub 离线，当前处于只读模式",
      })
    ).toBe(true)

    // JSON 字符串 / Error 包装形式
    const wrapped = new Error(
      JSON.stringify({
        code: "offline_cache_miss",
        message: "Hub 离线且本地无该条目缓存",
      })
    )
    expect(isHubSyncOfflineError(wrapped)).toBe(true)
    expect(parseHubSyncError(wrapped)).toEqual({
      code: "offline_cache_miss",
      message: "Hub 离线且本地无该条目缓存",
    })

    expect(
      isHubSyncNotConfiguredError({
        code: "not_configured",
        message: "当前未配置 Hub",
      })
    ).toBe(true)
    expect(parseHubSyncError(new Error("random failure"))).toBeNull()
  })

  it("R17/O03：会话代次区分同地址同节点换凭据，且慢快照绝不覆盖已收到的更新或墓碑", () => {
    const s1 = {
      configured: true,
      online: true,
      readonly: false,
      unauthorized: false,
      lastSeq: 10,
      catalogCount: 1,
      cachedBodyCount: 0,
      cachedBodyBytes: 0,
      hubUrl: "https://hub.example.com",
      nodeId: "node-same",
      lastError: null,
      sessionGeneration: 1,
    }
    const s2 = { ...s1, sessionGeneration: 2 }
    expect(getHubSessionKey(s1)).not.toBe(getHubSessionKey(s2))

    const prev = [
      {
        kind: "task" as const,
        id: "t1",
        revision: 3,
        seq: 30,
        meta: { title: "v3" },
        updated_at: 300,
        updated_by: "node-a",
        deleted: false,
      },
      {
        kind: "task" as const,
        id: "t2",
        revision: 4,
        seq: 40,
        meta: { title: "deleted" },
        updated_at: 400,
        updated_by: "node-a",
        deleted: true,
      },
    ]
    const slowSnapshot = [
      {
        kind: "task" as const,
        id: "t1",
        revision: 2,
        seq: 20,
        meta: { title: "v2-stale" },
        updated_at: 200,
        updated_by: "node-a",
        deleted: false,
      },
      {
        kind: "task" as const,
        id: "t2",
        revision: 3,
        seq: 35,
        meta: { title: "t2-before-delete" },
        updated_at: 350,
        updated_by: "node-a",
        deleted: false,
      },
    ]

    // 同域慢快照不能把 t1 倒退到 v2，也不能把已删 t2 复活
    const sameDomain = mergeCatalogSnapshotMonotonic(prev, slowSnapshot, true)
    expect(sameDomain.find((h) => h.id === "t1")?.revision).toBe(3)
    expect(sameDomain.find((h) => h.id === "t2")?.deleted).toBe(true)

    // 跨域切 Hub 时彻底替换，不残留旧域数据
    const crossDomain = mergeCatalogSnapshotMonotonic(prev, slowSnapshot, false)
    expect(crossDomain.find((h) => h.id === "t1")?.revision).toBe(2)

    // 单条乱序推送不倒退
    const afterStale = mergeSyncHeaderMonotonic(prev, slowSnapshot[0])
    expect(afterStale.find((h) => h.id === "t1")?.revision).toBe(3)
  })
})
