/**
 * 每设备有界本地持久化镜像（Bounded Local Replica）。
 *
 * 缓存契约：
 * - 派生来源：远端/本机权威数据库与服务端响应（项目列表 `folders`、会话概览 `session_overview`、
 *   近期活跃转录 `transcript`、工作区目录/Git 摘要 `workspace_digest`、任务/群组摘要 `tasks_groups`）。
 *   本地镜像为只读投影副本，原地 UPSERT，严禁写入代码源文件或二进制大文件。
 * - 失效与淘汰方：
 *   1. 远端增量/全量同步响应到达时原地覆盖更新；
 *   2. 超过时间窗（默认 30 天）自动过期失效；
 *   3. 单设备总占用超过硬上限（默认 100 MB）时按 LRU（`lastAccessedAt`）自动淘汰最旧条目；
 *   4. 调用方显式 `remove` / `clearDevice`（如设备删除或后端切换）时立即失效。
 * - 传输无关：按逻辑 `deviceScope`（`local` 或 `device:<id>`）隔离，不耦合任何底层组网协议。
 */

import { parseDeviceFolderId, parseDeviceRef } from "@/lib/transport/device"

/** 允许进入有界镜像的结构化热数据命名空间白名单。 */
export type ReplicaNamespace =
  | "folders"
  | "session_overview"
  | "transcript"
  | "workspace_digest"
  | "tasks_groups"

const ALLOWED_NAMESPACES = new Set<string>([
  "folders",
  "session_overview",
  "transcript",
  "workspace_digest",
  "tasks_groups",
])

/** 默认单设备硬上限：100 MB。 */
export const DEFAULT_MAX_DEVICE_BYTES = 100 * 1024 * 1024

/** 默认热数据时间窗：30 天。 */
export const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** 批量异步落盘防抖间隔（ms），避免频繁写入阻塞 UI 渲染线程。 */
export const DEFAULT_FLUSH_DEBOUNCE_MS = 500

const IDB_NAME = "berth.bounded-device-replica.v1"
const IDB_STORE = "entries"

export interface ReplicaRecord<T = unknown> {
  id: string
  deviceScope: string
  namespace: ReplicaNamespace
  key: string
  value: T
  cursor?: string | null
  sizeBytes: number
  updatedAt: number
  lastAccessedAt: number
}

export interface ReplicaPersistenceAdapter {
  loadAll(): Promise<ReplicaRecord[]>
  applyBatch(puts: ReplicaRecord[], deletes: string[]): Promise<void>
}

export interface BoundedDeviceReplicaOptions {
  maxDeviceBytes?: number
  maxAgeMs?: number
  flushDebounceMs?: number
  now?: () => number
  adapter?: ReplicaPersistenceAdapter | null
}

export interface UpsertOptions {
  cursor?: string | null
}

/** 根据路径推导所属设备作用域（传输无关）。 */
export function replicaScopeFromPath(path: string): string {
  const parsed = parseDeviceRef(path)
  return parsed ? `device:${parsed.deviceId}` : "local"
}

/** 根据项目 id 推导所属设备作用域（负 id 为远程设备项目）。 */
export function replicaScopeFromFolderId(folderId: number): string {
  const parsed = parseDeviceFolderId(folderId)
  return parsed ? `device:${parsed.deviceId}` : "local"
}

/** 根据设备 id 推导作用域（0 为本机）。 */
export function replicaScopeFromDeviceId(deviceId: number): string {
  return deviceId > 0 ? `device:${deviceId}` : "local"
}

function makeRecordId(
  deviceScope: string,
  namespace: ReplicaNamespace,
  key: string
): string {
  // 模板字符串中 NUL 必须写 \u0000，禁止 \0 / \x00。
  return `${deviceScope}\u0000${namespace}\u0000${key}`
}

function containsBinaryPayload(value: unknown, depth = 0): boolean {
  if (depth > 8 || value == null || typeof value !== "object") return false
  if (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof Blob !== "undefined" && value instanceof Blob)
  ) {
    return true
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (containsBinaryPayload(value[i], depth + 1)) return true
    }
    return false
  }
  for (const val of Object.values(value as Record<string, unknown>)) {
    if (containsBinaryPayload(val, depth + 1)) return true
  }
  return false
}

const utf8Encoder =
  typeof TextEncoder !== "undefined" ? new TextEncoder() : null

function measureRecordBytes(value: unknown, cursor?: string | null): number {
  try {
    const serialized = JSON.stringify(value) ?? ""
    const payloadLen = utf8Encoder
      ? utf8Encoder.encode(serialized).byteLength
      : serialized.length * 2
    const cursorLen = cursor ? cursor.length : 0
    return payloadLen + cursorLen
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/** 浏览器 / Tauri WebView 默认的 IndexedDB 持久化适配器。 */
function createIndexedDbAdapter(): ReplicaPersistenceAdapter | null {
  if (typeof indexedDB === "undefined") return null

  let dbPromise: Promise<IDBDatabase> | null = null
  const openDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1)
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: "id" })
          }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () =>
          reject(req.error ?? new Error("IndexedDB open failed"))
      } catch (err) {
        reject(err)
      }
    }).catch((err) => {
      dbPromise = null
      throw err
    })
    return dbPromise
  }

  return {
    async loadAll(): Promise<ReplicaRecord[]> {
      const db = await openDb()
      return new Promise<ReplicaRecord[]>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readonly")
        const store = tx.objectStore(IDB_STORE)
        const req = store.getAll()
        req.onsuccess = () =>
          resolve((req.result as ReplicaRecord[] | undefined) ?? [])
        req.onerror = () =>
          reject(req.error ?? new Error("IndexedDB getAll failed"))
      })
    },
    async applyBatch(puts: ReplicaRecord[], deletes: string[]): Promise<void> {
      if (puts.length === 0 && deletes.length === 0) return
      const db = await openDb()
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readwrite")
        const store = tx.objectStore(IDB_STORE)
        for (const id of deletes) {
          store.delete(id)
        }
        for (const record of puts) {
          store.put(record)
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () =>
          reject(tx.error ?? new Error("IndexedDB batch failed"))
      })
    },
  }
}

export class BoundedDeviceReplica {
  private readonly maxDeviceBytes: number
  private readonly maxAgeMs: number
  private readonly flushDebounceMs: number
  private readonly now: () => number
  private readonly adapter: ReplicaPersistenceAdapter | null

  /** 内存热投影表：主键 -> 记录（与持久化层保持最终一致）。 */
  private records = new Map<string, ReplicaRecord>()
  /** 每设备当前已占字节数缓存（派生自 `records`，每次增删改同步维护）。 */
  private deviceBytes = new Map<string, number>()

  private pendingPuts = new Map<string, ReplicaRecord>()
  private pendingDeletes = new Set<string>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private hydrated = false
  private hydrating: Promise<void> | null = null
  private hydrateListeners = new Set<() => void>()

  constructor(options: BoundedDeviceReplicaOptions = {}) {
    this.maxDeviceBytes = options.maxDeviceBytes ?? DEFAULT_MAX_DEVICE_BYTES
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS
    this.flushDebounceMs = options.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS
    this.now = options.now ?? (() => Date.now())
    this.adapter =
      options.adapter === undefined ? createIndexedDbAdapter() : options.adapter
  }

  /** 启动异步水合（幂等），将持久化镜像加载进内存并清理过期/超限条目。 */
  hydrate(): Promise<void> {
    if (this.hydrated) return Promise.resolve()
    if (this.hydrating) return this.hydrating
    if (!this.adapter) {
      this.hydrated = true
      return Promise.resolve()
    }
    this.hydrating = this.adapter
      .loadAll()
      .then((loaded) => {
        const currentTime = this.now()
        const touchedScopes = new Set<string>()
        for (const record of loaded) {
          if (!ALLOWED_NAMESPACES.has(record.namespace)) {
            this.queueDelete(record.id)
            continue
          }
          if (currentTime - record.updatedAt > this.maxAgeMs) {
            this.queueDelete(record.id)
            continue
          }
          // 内存里若有更新的写入，不让旧落盘数据倒灌覆盖。
          const existing = this.records.get(record.id)
          if (existing && existing.updatedAt >= record.updatedAt) continue
          if (existing) {
            this.adjustDeviceBytes(existing.deviceScope, -existing.sizeBytes)
          }
          this.records.set(record.id, record)
          this.adjustDeviceBytes(record.deviceScope, record.sizeBytes)
          touchedScopes.add(record.deviceScope)
        }
        for (const scope of touchedScopes) {
          this.evictScope(scope, currentTime)
        }
        this.hydrated = true
        for (const listener of this.hydrateListeners) {
          try {
            listener()
          } catch {
            // 监听方异常不影响其他水合回调。
          }
        }
      })
      .catch(() => {
        // 持久化层不可用时静默降级为纯内存镜像，不阻塞业务流程。
        this.hydrated = true
      })
      .finally(() => {
        this.hydrating = null
      })
    return this.hydrating
  }

  /** 订阅首次水合完成事件（若已水合则立即忽略）。 */
  onHydrated(listener: () => void): () => void {
    this.hydrateListeners.add(listener)
    return () => {
      this.hydrateListeners.delete(listener)
    }
  }

  /** 同步 0ms 读取指定条目；命中时刷新 LRU 访问时间，过期则自动删除并返回 null。 */
  get<T>(
    deviceScope: string,
    namespace: ReplicaNamespace,
    key: string
  ): ReplicaRecord<T> | null {
    if (!ALLOWED_NAMESPACES.has(namespace)) return null
    const id = makeRecordId(deviceScope, namespace, key)
    const record = this.records.get(id)
    if (!record) return null
    const currentTime = this.now()
    if (currentTime - record.updatedAt > this.maxAgeMs) {
      this.deleteById(id)
      return null
    }
    record.lastAccessedAt = currentTime
    this.queuePut(record)
    return record as ReplicaRecord<T>
  }

  /** 按命名空间与业务键跨设备作用域同步查找（适用于冷启动仅持有全局唯一 id 的场景）。 */
  findByKey<T>(
    namespace: ReplicaNamespace,
    key: string
  ): ReplicaRecord<T> | null {
    if (!ALLOWED_NAMESPACES.has(namespace)) return null
    const currentTime = this.now()
    for (const record of this.records.values()) {
      if (record.namespace !== namespace || record.key !== key) continue
      if (currentTime - record.updatedAt > this.maxAgeMs) {
        this.deleteById(record.id)
        continue
      }
      record.lastAccessedAt = currentTime
      this.queuePut(record)
      return record as ReplicaRecord<T>
    }
    return null
  }

  /**
   * 原地 UPSERT 一条结构化热数据：
   * - 校验命名空间白名单与无二进制载荷；
   * - 单条超过设备总配额时直接拒绝（返回 false），保证总占用永不超限；
   * - 写入后立即执行 30 天过期清理与 LRU 淘汰。
   */
  upsert<T>(
    deviceScope: string,
    namespace: ReplicaNamespace,
    key: string,
    value: T,
    options?: UpsertOptions
  ): boolean {
    if (!ALLOWED_NAMESPACES.has(namespace)) return false
    if (containsBinaryPayload(value)) return false
    const sizeBytes = measureRecordBytes(value, options?.cursor)
    if (!Number.isFinite(sizeBytes) || sizeBytes > this.maxDeviceBytes) {
      return false
    }

    const currentTime = this.now()
    const id = makeRecordId(deviceScope, namespace, key)
    const existing = this.records.get(id)
    if (existing) {
      this.adjustDeviceBytes(deviceScope, -existing.sizeBytes)
    }
    const record: ReplicaRecord<T> = {
      id,
      deviceScope,
      namespace,
      key,
      value,
      cursor: options?.cursor ?? null,
      sizeBytes,
      updatedAt: currentTime,
      lastAccessedAt: currentTime,
    }
    this.records.set(id, record)
    this.adjustDeviceBytes(deviceScope, sizeBytes)
    this.queuePut(record)
    this.evictScope(deviceScope, currentTime, id)
    return true
  }

  /** 删除单条镜像记录。 */
  remove(deviceScope: string, namespace: ReplicaNamespace, key: string): void {
    this.deleteById(makeRecordId(deviceScope, namespace, key))
  }

  /** 清空指定设备的全部镜像记录（如设备被移除时）。 */
  clearDevice(deviceScope: string): void {
    for (const [id, record] of this.records) {
      if (record.deviceScope === deviceScope) {
        this.records.delete(id)
        this.queueDelete(id)
      }
    }
    this.deviceBytes.delete(deviceScope)
  }

  /** 清空全部内存镜像（用于测试或后端重置）。 */
  clearAll(): void {
    for (const id of this.records.keys()) {
      this.queueDelete(id)
    }
    this.records.clear()
    this.deviceBytes.clear()
  }

  /** 查询指定设备当前镜像占用字节数。 */
  getDeviceUsageBytes(deviceScope: string): number {
    return this.deviceBytes.get(deviceScope) ?? 0
  }

  /** 查询指定设备当前镜像条目数。 */
  getDeviceEntryCount(deviceScope: string): number {
    let count = 0
    for (const record of this.records.values()) {
      if (record.deviceScope === deviceScope) count += 1
    }
    return count
  }

  /** 立即把防抖队列刷入持久化适配器（测试或页面卸载前可用）。 */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.adapter) {
      this.pendingPuts.clear()
      this.pendingDeletes.clear()
      return
    }
    if (this.pendingPuts.size === 0 && this.pendingDeletes.size === 0) return
    const puts = [...this.pendingPuts.values()]
    const deletes = [...this.pendingDeletes]
    this.pendingPuts.clear()
    this.pendingDeletes.clear()
    try {
      await this.adapter.applyBatch(puts, deletes)
    } catch {
      // 落盘失败不影响内存态读取，下次写入会重新同步。
    }
  }

  private adjustDeviceBytes(deviceScope: string, delta: number): void {
    const next = Math.max(0, (this.deviceBytes.get(deviceScope) ?? 0) + delta)
    if (next === 0) this.deviceBytes.delete(deviceScope)
    else this.deviceBytes.set(deviceScope, next)
  }

  private deleteById(id: string): void {
    const existing = this.records.get(id)
    if (!existing) return
    this.records.delete(id)
    this.adjustDeviceBytes(existing.deviceScope, -existing.sizeBytes)
    this.queueDelete(id)
  }

  private evictScope(
    deviceScope: string,
    currentTime: number,
    keepId?: string
  ): void {
    const scopeRecords: ReplicaRecord[] = []
    for (const record of this.records.values()) {
      if (record.deviceScope !== deviceScope) continue
      if (
        record.id !== keepId &&
        currentTime - record.updatedAt > this.maxAgeMs
      ) {
        this.deleteById(record.id)
      } else {
        scopeRecords.push(record)
      }
    }

    let total = this.deviceBytes.get(deviceScope) ?? 0
    if (total <= this.maxDeviceBytes) return

    // 按最近访问时间升序（最久未用优先淘汰）；同等时间按更新时间升序。
    scopeRecords.sort(
      (a, b) => a.lastAccessedAt - b.lastAccessedAt || a.updatedAt - b.updatedAt
    )
    for (const record of scopeRecords) {
      if (total <= this.maxDeviceBytes) break
      if (record.id === keepId) continue
      this.deleteById(record.id)
      total -= record.sizeBytes
    }
  }

  private queuePut(record: ReplicaRecord): void {
    if (!this.adapter) return
    this.pendingDeletes.delete(record.id)
    this.pendingPuts.set(record.id, record)
    this.scheduleFlush()
  }

  private queueDelete(id: string): void {
    if (!this.adapter) return
    this.pendingPuts.delete(id)
    this.pendingDeletes.add(id)
    this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flush()
    }, this.flushDebounceMs)
  }
}

/** 全局每设备有界本地镜像单例。 */
export const boundedDeviceReplica = new BoundedDeviceReplica()

if (typeof window !== "undefined") {
  void boundedDeviceReplica.hydrate()
}
