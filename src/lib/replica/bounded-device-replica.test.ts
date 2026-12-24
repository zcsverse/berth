import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BoundedDeviceReplica,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_DEVICE_BYTES,
  type ReplicaNamespace,
  type ReplicaPersistenceAdapter,
  type ReplicaRecord,
} from "./bounded-device-replica"

function createMemoryAdapter() {
  const persisted = new Map<string, ReplicaRecord>()
  const applyBatch = vi.fn(async (puts: ReplicaRecord[], deletes: string[]) => {
    for (const id of deletes) persisted.delete(id)
    for (const rec of puts) persisted.set(rec.id, { ...rec })
  })
  const loadAll = vi.fn(async () =>
    [...persisted.values()].map((rec) => ({ ...rec }))
  )
  const adapter: ReplicaPersistenceAdapter = { loadAll, applyBatch }
  return { adapter, persisted, applyBatch, loadAll }
}

afterEach(() => {
  vi.useRealTimers()
})

describe("BoundedDeviceReplica (FR-B05)", () => {
  it("exposes default 100 MB / 30 days bounds and performs in-place UPSERT", () => {
    expect(DEFAULT_MAX_DEVICE_BYTES).toBe(100 * 1024 * 1024)
    expect(DEFAULT_MAX_AGE_MS).toBe(30 * 24 * 60 * 60 * 1000)

    const replica = new BoundedDeviceReplica({ adapter: null })
    expect(
      replica.upsert("device:1", "folders", "list", [{ id: 1, name: "a" }])
    ).toBe(true)
    const size1 = replica.getDeviceUsageBytes("device:1")
    expect(replica.getDeviceEntryCount("device:1")).toBe(1)

    // 同键重复写入：原地覆盖，不产生重复堆积
    expect(
      replica.upsert("device:1", "folders", "list", [{ id: 1, name: "b" }])
    ).toBe(true)
    expect(replica.getDeviceEntryCount("device:1")).toBe(1)
    expect(replica.getDeviceUsageBytes("device:1")).toBe(size1)
    expect(replica.get("device:1", "folders", "list")?.value).toEqual([
      { id: 1, name: "b" },
    ])
  })

  it("evicts least recently used entries past the device cap (AC-B09)", () => {
    let clock = 1_000
    const replica = new BoundedDeviceReplica({
      maxDeviceBytes: 260,
      now: () => clock,
      adapter: null,
    })

    const chunk = "x".repeat(90)
    replica.upsert("device:7", "tasks_groups", "k1", { text: chunk })
    clock += 10
    replica.upsert("device:7", "tasks_groups", "k2", { text: chunk })
    clock += 10

    // 读取 k1 刷新其 LRU 访问时间，使 k2 成为最久未用
    expect(replica.get("device:7", "tasks_groups", "k1")?.value).toEqual({
      text: chunk,
    })
    clock += 10

    // 写入 k3 超出 260 字节上限：应淘汰 k2，保留 k1 与 k3，且总占用永不超限
    replica.upsert("device:7", "tasks_groups", "k3", { text: chunk })
    expect(replica.getDeviceUsageBytes("device:7")).toBeLessThanOrEqual(260)
    expect(replica.get("device:7", "tasks_groups", "k2")).toBeNull()
    expect(replica.get("device:7", "tasks_groups", "k1")).not.toBeNull()
    expect(replica.get("device:7", "tasks_groups", "k3")).not.toBeNull()

    // 另一台设备配额独立隔离
    expect(
      replica.upsert("device:8", "tasks_groups", "other", { text: chunk })
    ).toBe(true)
    expect(replica.getDeviceUsageBytes("device:7")).toBeLessThanOrEqual(260)
  })

  it("enforces 30-day window and rejects binary or oversized payloads", () => {
    let clock = 10_000
    const replica = new BoundedDeviceReplica({
      maxDeviceBytes: 128,
      maxAgeMs: 1_000,
      now: () => clock,
      adapter: null,
    })

    expect(
      replica.upsert("device:1", "workspace_digest", "f1", { items: [] })
    ).toBe(true)

    // 拒绝非法命名空间、二进制资产与超单设备配额的大载荷
    expect(
      replica.upsert(
        "device:1",
        "source_files" as unknown as ReplicaNamespace,
        "a.ts",
        "const x = 1"
      )
    ).toBe(false)
    expect(
      replica.upsert("device:1", "tasks_groups", "bin", {
        bytes: new Uint8Array([1, 2, 3]),
      })
    ).toBe(false)
    expect(
      replica.upsert("device:1", "tasks_groups", "huge", {
        body: "a".repeat(200),
      })
    ).toBe(false)

    // 超过时间窗自动过期失效
    clock += 1_500
    expect(replica.get("device:1", "workspace_digest", "f1")).toBeNull()
    expect(replica.getDeviceUsageBytes("device:1")).toBe(0)
  })

  it("batches async persistence with debounce and hydrates across restarts (AC-B08)", async () => {
    vi.useFakeTimers()
    let clock = 5_000
    const { adapter, applyBatch } = createMemoryAdapter()

    const firstSession = new BoundedDeviceReplica({
      flushDebounceMs: 500,
      now: () => clock,
      adapter,
    })
    firstSession.upsert("device:3", "folders", "all", [
      { id: -3000001, name: "repo" },
    ])
    firstSession.upsert("device:3", "workspace_digest", "-3000001", {
      items: [{ id: "s1", title: "Fix bug" }],
    })
    // 防抖窗口内尚未落盘
    expect(applyBatch).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(500)
    expect(applyBatch).toHaveBeenCalledTimes(1)

    // 模拟重启：全新实例从持久化层水合后 0ms 即可读到上次的项目列表与工作区摘要
    clock += 100
    const restarted = new BoundedDeviceReplica({
      flushDebounceMs: 500,
      now: () => clock,
      adapter,
    })
    await restarted.hydrate()
    expect(restarted.get("device:3", "folders", "all")?.value).toEqual([
      { id: -3000001, name: "repo" },
    ])
    expect(
      restarted.get("device:3", "workspace_digest", "-3000001")?.value
    ).toEqual({
      items: [{ id: "s1", title: "Fix bug" }],
    })
  })
})
