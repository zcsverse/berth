"use client"

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"
import {
  getWorkspaceSnapshot,
  startWorkspaceStateStream,
  stopWorkspaceStateStream,
  type WorkspaceColdStartHashes,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import {
  HOST_EVENTS_LOST_EVENT,
  HOST_REPLACED_EVENT,
  subscribeLocalAppEvent,
} from "@/lib/desktop/platform"
import { subscribe } from "@/lib/platform"
import {
  boundedDeviceReplica,
  replicaScopeFromPath,
} from "@/lib/replica/bounded-device-replica"
import {
  deviceLineState,
  deviceOf,
  watchDeviceLines,
} from "@/lib/transport/device"
import type {
  FileTreeNode,
  WorkspaceDelta,
  WorkspaceGitUpsert,
  WorkspaceTreeUpsert,
  WorkspaceDeltaEnvelope,
  WorkspaceGitEntry,
  WorkspaceSnapshotResponse,
  WorkspaceStateEvent,
} from "@/lib/types"

type WorkspaceHealth = "healthy" | "resyncing" | "degraded"

function isNotFound(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "not_found"
}

// What a subscription consumes from the stream:
//   "full"  — tree + git snapshots + changed_paths (aux file tree, git
//             panels). The backend runs tree/git scans per watch batch
//             while at least one full subscriber exists on the root.
//   "paths" — changed_paths only (open-file watching, expanded-directory
//             watching, office auto-preview). A root with only paths
//             subscribers costs nothing per batch beyond debounced FS events.
export type WorkspaceWatchMode = "full" | "paths"

// Opaque handle returned by acquire(). Release is BY TOKEN and idempotent:
// releasing the same token twice is a no-op, so double-invoked effect
// cleanups (StrictMode) cannot corrupt the refcount, and the full/paths
// tally is derived from set sizes — never from an error-prone counter.
export interface WorkspaceWatchToken {
  readonly mode: WorkspaceWatchMode
}

export interface WorkspaceStateView {
  rootPath: string
  seq: number
  version: number
  health: WorkspaceHealth
  tree: FileTreeNode[]
  git: WorkspaceGitEntry[]
  error: string | null
  degraded: boolean
  isGitRepo: boolean
}

export type WorkspaceEnvelopeListener = (envelope: {
  seq: number
  kind: string
  changed_paths: string[]
  removed_paths?: string[]
}) => void

export interface WorkspaceStateResult extends WorkspaceStateView {
  requestResync: (reason?: string) => Promise<void>
  restart: () => Promise<void>
  subscribeEnvelopes: (listener: WorkspaceEnvelopeListener) => () => void
}

// 2：事件可带 tree_patch / git_patch；宿主据此决定重拉快照时能否回放补丁。
const WORKSPACE_PROTOCOL_VERSION = 2
const STORE_EVICT_DELAY_MS = 120_000
// Warm 保活池配置：无订阅者后继续维持后端流连接，切回时直接复用 seq 增量追平，避免重复冷扫全量快照。
export const MAX_WARM_STORES = 3
export const WARM_KEEP_ALIVE_MS = 180_000

const EMPTY_STATE: WorkspaceStateView = {
  rootPath: "",
  seq: 0,
  version: WORKSPACE_PROTOCOL_VERSION,
  health: "healthy",
  tree: [],
  git: [],
  error: null,
  degraded: false,
  isGitRepo: true,
}

function normalizeComparePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}

// Next.js dev overlay 会把 console.error 的对象参数序列化成 `{}`（Error 实例
// JSON.stringify 也是 `{}`），真实字段只在 DevTools 里可展开。这里额外拼一行
// 结构化摘要，保证任何控制台都能读到失败原因。
function describeError(error: unknown): string {
  if (error === null || error === undefined) return String(error)
  if (typeof error === "string") return error
  const parts: string[] = []
  const name = (error as { name?: unknown }).name
  const message = (error as { message?: unknown }).message
  const code = (error as { code?: unknown }).code
  const detail = (error as { detail?: unknown }).detail
  if (typeof name === "string" && name !== "Error") parts.push(name)
  if (typeof message === "string" && message) parts.push(message)
  if (code !== undefined) parts.push(`code=${String(code)}`)
  if (typeof detail === "string" && detail) parts.push(`detail=${detail}`)
  if (parts.length === 0) {
    try {
      return JSON.stringify(error) ?? String(error)
    } catch {
      return String(error)
    }
  }
  return parts.join(" | ")
}

function withoutPath<T>(
  list: T[],
  path: string,
  key: (item: T) => string
): T[] | null {
  const index = list.findIndex((item) => key(item) === path)
  if (index < 0) return null
  return [...list.slice(0, index), ...list.slice(index + 1)]
}

// 按新列表的下标插入；下标超出说明快照与补丁的基线不符。
function insertAt<T>(list: T[], index: number, item: T): T[] | null {
  if (index > list.length) return null
  return [...list.slice(0, index), item, ...list.slice(index)]
}

const nodePath = (node: FileTreeNode) => node.path

// 不改原数组：沿 parent 路径逐层复制，返回新树；找不到该目录返回 null。
function updateChildren(
  nodes: FileTreeNode[],
  parent: string,
  update: (children: FileTreeNode[]) => FileTreeNode[] | null
): FileTreeNode[] | null {
  if (parent === "") return update(nodes)
  const index = nodes.findIndex(
    (node) =>
      node.kind === "dir" &&
      (node.path === parent || parent.startsWith(`${node.path}/`))
  )
  const dir = nodes[index]
  if (!dir || dir.kind !== "dir") return null
  const children =
    dir.path === parent
      ? update(dir.children)
      : updateChildren(dir.children, parent, update)
  if (!children) return null
  const next = nodes.slice()
  next[index] = { ...dir, children }
  return next
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/")
  return slash < 0 ? "" : path.slice(0, slash)
}

// 与宿主 `apply_tree_patch` 同序：先删 removals 与所有 upsert 的旧条目，剩下的是保留条目，
// 再按下标从小到大插入；边删边插时后面才处理的同路径旧条目会把下标顶偏。
function applyTreePatch(
  tree: FileTreeNode[],
  upserts: WorkspaceTreeUpsert[],
  removals: string[]
): FileTreeNode[] | null {
  let next: FileTreeNode[] | null = tree
  for (const path of removals) {
    next = updateChildren(next, parentOf(path), (children) =>
      withoutPath(children, path, nodePath)
    )
    if (!next) return null
  }
  for (const { parent, node } of upserts) {
    next = updateChildren(next, parent, (children) =>
      children.filter((child) => child.path !== node.path)
    )
    if (!next) return null
  }
  for (const { parent, index, node } of upserts) {
    next = updateChildren(next, parent, (children) =>
      insertAt(children, index, node)
    )
    if (!next) return null
  }
  return next
}

function applyGitPatch(
  git: WorkspaceGitEntry[],
  upserts: WorkspaceGitUpsert[],
  removals: string[]
): WorkspaceGitEntry[] | null {
  const entryPath = (entry: WorkspaceGitEntry) => entry.path
  let next: WorkspaceGitEntry[] | null = git
  for (const path of removals) {
    next = withoutPath(next, path, entryPath)
    if (!next) return null
  }
  const upserted = new Set(upserts.map(({ entry }) => entry.path))
  next = next.filter((entry) => !upserted.has(entry.path))
  for (const { index, entry } of upserts) {
    next = insertAt(next, index, entry)
    if (!next) return null
  }
  return next
}

/** 应用一条 delta；补丁对不上当前快照或 kind 不认识时返回 null，调用方重拉快照。 */
export function applyDeltaToState(
  state: WorkspaceStateView,
  delta: WorkspaceDelta
): WorkspaceStateView | null {
  switch (delta.kind) {
    case "tree_replace":
      return { ...state, tree: delta.nodes }
    case "tree_patch": {
      const tree = applyTreePatch(state.tree, delta.upserts, delta.removals)
      return tree && { ...state, tree }
    }
    case "git_replace":
      return { ...state, git: delta.entries }
    case "git_patch": {
      const git = applyGitPatch(state.git, delta.upserts, delta.removals)
      return git && { ...state, git }
    }
    case "meta":
      return state
    default:
      return null
  }
}

function applyDeltaEnvelope(
  state: WorkspaceStateView,
  envelope: WorkspaceDeltaEnvelope
): WorkspaceStateView {
  let next = state
  for (const delta of envelope.payload) {
    const applied = applyDeltaToState(next, delta)
    if (!applied) throw new Error("workspace state delta does not apply")
    next = applied
  }
  return {
    ...next,
    seq: envelope.seq,
    version: WORKSPACE_PROTOCOL_VERSION,
    health: envelope.requires_resync ? "resyncing" : "healthy",
    error: envelope.requires_resync ? "resync requested" : null,
  }
}

interface WorkspaceDigestReplica {
  tree: FileTreeNode[]
  git: WorkspaceGitEntry[]
  treeHash: string | null
  gitHash: string | null
  isGitRepo: boolean
}

function applySnapshot(
  state: WorkspaceStateView,
  snapshot: WorkspaceSnapshotResponse
): WorkspaceStateView {
  if (snapshot.full) {
    if (snapshot.seq < state.seq) {
      return state
    }
    return {
      rootPath: snapshot.root_path,
      seq: snapshot.seq,
      version: snapshot.version,
      health: "healthy",
      tree: snapshot.tree_unchanged
        ? state.tree
        : (snapshot.tree_snapshot ?? []),
      git: snapshot.git_unchanged ? state.git : (snapshot.git_snapshot ?? []),
      error: null,
      degraded: snapshot.degraded,
      isGitRepo: snapshot.is_git_repo,
    }
  }

  let next = state
  const ordered = [...snapshot.deltas].sort(
    (left, right) => left.seq - right.seq
  )

  for (const envelope of ordered) {
    if (envelope.seq <= next.seq) continue
    if (envelope.seq !== next.seq + 1) {
      throw new Error("workspace state delta gap")
    }
    next = applyDeltaEnvelope(next, envelope)
  }

  return {
    ...next,
    seq: Math.max(next.seq, snapshot.seq),
    version: snapshot.version,
    health: "healthy",
    error: null,
    degraded: snapshot.degraded,
    isGitRepo: snapshot.is_git_repo,
  }
}

class WorkspaceStateStore {
  readonly rootPath: string
  private readonly normalizedRootPath: string
  private listeners = new Set<() => void>()
  private envelopeListeners = new Set<WorkspaceEnvelopeListener>()
  private state: WorkspaceStateView
  private fullTokens = new Set<WorkspaceWatchToken>()
  private pathsTokens = new Set<WorkspaceWatchToken>()
  // Scan mode our CURRENT backend subscription was registered with. Only
  // syncBackendMode transitions it (start new mode → adopt → stop old),
  // so the backend's per-root full-subscriber count stays balanced.
  private backendWantsTreeGit = true
  private modeSync: Promise<void> | null = null
  private modeSyncQueued = false
  private started = false
  private starting: Promise<void> | null = null
  private stopping: Promise<void> | null = null
  private unlisten: (() => void) | null = null
  private resyncInFlight: Promise<void> | null = null
  private restarting: Promise<void> | null = null
  private lifecycleId = 0
  private evictionTimer: ReturnType<typeof setTimeout> | null = null
  private shutdownTimer: ReturnType<typeof setTimeout> | null = null
  private hasBaselineSnapshot = false
  // 登记所在的后端流；resync 拿到别的标识说明宿主重启过、本页的登记已丢
  private streamId: string | undefined
  // 缓存：最近一次服务端确认的目录树与 Git 状态摘要（用于冷启动摘要握手）。
  // 派生来源：服务端 WorkspaceSnapshotResponse.tree_hash / git_hash 或本地有界镜像 workspace_digest。
  // 失效方：服务端下发新快照哈希时覆写；收到增量 delta 后本地树变更时清空旧哈希，避免下次冷启动误命中。
  private treeHash: string | null = null
  private gitHash: string | null = null

  constructor(rootPath: string) {
    this.rootPath = rootPath
    this.normalizedRootPath = normalizeComparePath(rootPath)
    const cached = boundedDeviceReplica.get<WorkspaceDigestReplica>(
      replicaScopeFromPath(rootPath),
      "workspace_digest",
      this.normalizedRootPath
    )?.value
    this.treeHash = cached?.treeHash ?? null
    this.gitHash = cached?.gitHash ?? null
    this.state = {
      ...EMPTY_STATE,
      rootPath,
      ...(cached
        ? {
            tree: cached.tree,
            git: cached.git,
            isGitRepo: cached.isGitRepo,
          }
        : {}),
    }
  }

  private buildColdStartHashes(
    wantsTreeGit: boolean
  ): WorkspaceColdStartHashes | undefined {
    if (!wantsTreeGit) return undefined
    if (!this.treeHash && !this.gitHash) return undefined
    return {
      ...(this.treeHash ? { treeHash: this.treeHash } : {}),
      ...(this.gitHash ? { gitHash: this.gitHash } : {}),
    }
  }

  private recordSnapshotHashes(
    snapshot: WorkspaceSnapshotResponse,
    wantsTreeGit: boolean
  ): void {
    if (!wantsTreeGit) return
    if (snapshot.tree_hash !== undefined) {
      this.treeHash = snapshot.tree_hash ?? null
    }
    if (snapshot.git_hash !== undefined) {
      this.gitHash = snapshot.git_hash ?? null
    }
    if (this.treeHash || this.gitHash) {
      boundedDeviceReplica.upsert<WorkspaceDigestReplica>(
        replicaScopeFromPath(this.rootPath),
        "workspace_digest",
        this.normalizedRootPath,
        {
          tree: this.state.tree,
          git: this.state.git,
          treeHash: this.treeHash,
          gitHash: this.gitHash,
          isGitRepo: this.state.isGitRepo,
        },
        { cursor: this.treeHash ?? this.gitHash }
      )
    }
  }

  getSnapshot = (): WorkspaceStateView => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  subscribeEnvelopes = (listener: WorkspaceEnvelopeListener): (() => void) => {
    this.envelopeListeners.add(listener)
    return () => {
      this.envelopeListeners.delete(listener)
    }
  }

  private get tokenCount(): number {
    return this.fullTokens.size + this.pathsTokens.size
  }

  // The aggregate scan mode this store needs from the backend right now.
  private get wantsTreeGit(): boolean {
    return this.fullTokens.size > 0
  }

  acquire = (mode: WorkspaceWatchMode = "full"): WorkspaceWatchToken => {
    const token: WorkspaceWatchToken = { mode }
    const wasShutdownPending = this.shutdownTimer !== null
    leaveWarmPool(this)
    this.cancelPendingShutdown()
    this.cancelEviction()
    const isFirstToken = this.tokenCount === 0
    const fullBefore = this.fullTokens.size
    if (mode === "full") {
      this.fullTokens.add(token)
    } else {
      this.pathsTokens.add(token)
    }
    if (isFirstToken) {
      const canReuseLifecycle =
        this.lifecycleId > 0 &&
        (this.started || this.starting !== null || this.stopping !== null)
      if (!canReuseLifecycle) {
        this.lifecycleId += 1
      }
      const lifecycleId = this.lifecycleId
      void this.ensureStarted(lifecycleId)

      // Re-acquired within the shutdown grace window: ensureStarted is a
      // no-op because `started` is still true, but events fired while
      // the token count was 0 may have been silently dropped (broadcaster
      // has no receivers during a brief SSE reconnect, or the event landed
      // during the grace and got coalesced). Pull a delta-replay snapshot
      // so we don't keep showing pre-event state — typical symptom is git
      // status / file tree not updating after the user switched away while
      // an agent commit was in flight.
      //
      // Gated on `started` so we don't race a resync against a still-in-
      // flight initial start: in that window the backend stream may not
      // be registered yet and getWorkspaceSnapshot would return not_found,
      // bouncing us into a needless degraded state.
      if (wasShutdownPending && this.started) {
        void this.requestResync("reacquired_within_grace")
        // The surviving backend subscription still carries the mode from
        // before the grace window — reconcile if the aggregate changed.
        this.syncBackendMode()
      }
    } else if (mode === "full" && fullBefore === 0) {
      // paths → full upgrade: the backend must start scanning tree/git
      // and backfill a fresh full snapshot.
      this.syncBackendMode()
    }
    return token
  }

  release = (token: WorkspaceWatchToken) => {
    const removed =
      token.mode === "full"
        ? this.fullTokens.delete(token)
        : this.pathsTokens.delete(token)
    // Unknown or already-released token — idempotent no-op by design.
    if (!removed) return
    if (this.tokenCount === 0) {
      const lifecycleId = this.lifecycleId
      this.scheduleShutdown(lifecycleId)
      enterWarmPool(this)
      return
    }
    if (token.mode === "full" && this.fullTokens.size === 0) {
      // full → paths downgrade: the stream stays up (paths tokens remain),
      // the backend just stops scanning tree/git per batch.
      this.syncBackendMode()
    }
  }

  // Reconcile the backend subscription's scan mode with the local token
  // aggregate. Transitions are serialized; a change arriving mid-transition
  // queues exactly one more reconciliation pass. Ordering invariant: the
  // new-mode backend ref is added BEFORE the old one is released, so the
  // backend's total refcount never touches zero mid-transition (which
  // would tear down the watcher and drop events).
  private syncBackendMode = () => {
    if (this.modeSync) {
      this.modeSyncQueued = true
      return
    }
    const run = async () => {
      do {
        this.modeSyncQueued = false
        if (!this.started) return
        const desired = this.wantsTreeGit
        if (desired === this.backendWantsTreeGit) return
        const previous = this.backendWantsTreeGit
        try {
          const hashes = this.buildColdStartHashes(desired)
          const snapshot = hashes
            ? await startWorkspaceStateStream(this.rootPath, desired, hashes)
            : await startWorkspaceStateStream(this.rootPath, desired)
          this.backendWantsTreeGit = desired
          const replaced = snapshot.stream_id !== this.streamId
          this.streamId = snapshot.stream_id
          // An upgrade returns a freshly-scanned full snapshot (the
          // backend refreshes tree/git for the first full subscriber);
          // a downgrade returns the cached one — applying is harmless.
          this.patchState((prev) => applySnapshot(prev, snapshot))
          this.recordSnapshotHashes(snapshot, desired)
          if (snapshot.full) {
            this.hasBaselineSnapshot = true
          }
          // 流已换新：旧登记随旧宿主没了，再 stop 会减掉别人的引用
          if (replaced) continue
          await stopWorkspaceStateStream(this.rootPath, previous).catch(
            () => {}
          )
        } catch {
          // Transition failed (backend unreachable). Keep the previous
          // subscription; the next token change retries.
          return
        }
      } while (this.modeSyncQueued)
    }
    this.modeSync = run().finally(() => {
      this.modeSync = null
    })
  }

  requestResync = async (reason?: string) => {
    void reason
    // 尚未启动或启动失败时，没有后端 stream 可同步。
    if (!this.started) return
    if (this.resyncInFlight) return this.resyncInFlight
    const lifecycleId = this.lifecycleId

    const run = async () => {
      this.patchState((prev) => ({
        ...prev,
        health: "resyncing",
      }))

      try {
        const sinceSeq = this.hasBaselineSnapshot ? this.state.seq : undefined
        const fetched = await getWorkspaceSnapshot(
          this.rootPath,
          sinceSeq,
          WORKSPACE_PROTOCOL_VERSION
        )
        if (!this.isLifecycleCurrent(lifecycleId)) return
        // 对方自己也开着这个目录：重启后流还在，但已不是登记时的那条
        if (fetched.stream_id !== this.streamId) {
          this.hostReplaced()
          return
        }
        const snapshot = await this.applyFetchedSnapshot(fetched)
        if (snapshot.full) {
          this.hasBaselineSnapshot = true
        } else {
          // Forward replayed envelopes so downstream cache-invalidation
          // hooks catch up on FS activity that happened while disconnected.
          for (const envelope of snapshot.deltas) {
            this.notifyEnvelope({
              seq: envelope.seq,
              kind: envelope.kind,
              changed_paths: envelope.changed_paths ?? [],
              removed_paths: envelope.removed_paths ?? [],
            })
          }
        }
      } catch (error) {
        // 期间已重新启动：结果由新一轮负责，旧请求的失败不算数
        if (!this.isLifecycleCurrent(lifecycleId)) return
        // 宿主说没有这条流：它重启过，登记已丢，重新登记（目录真没了由启动那步标 degraded）
        if (isNotFound(error)) {
          this.hostReplaced()
          return
        }
        // resync 失败的原始错误要在控制台留底，否则 degraded 只剩一行字符串。
        console.error(
          "[workspace-state] resync failed:",
          describeError(error),
          error
        )
        this.patchState((prev) => ({
          ...prev,
          health: "degraded",
          error: toErrorMessage(error),
        }))
      }
    }

    this.resyncInFlight = run().finally(() => {
      this.resyncInFlight = null
    })

    return this.resyncInFlight
  }

  restart = async (): Promise<void> => {
    if (this.restarting) return this.restarting

    const run = async () => {
      const prevLifecycleId = this.lifecycleId
      leaveWarmPool(this)
      this.cancelPendingShutdown()
      this.cancelEviction()

      this.patchState((prev) => ({
        ...prev,
        health: "resyncing",
      }))

      await this.shutdown(prevLifecycleId)

      this.lifecycleId += 1
      const nextLifecycleId = this.lifecycleId
      this.hasBaselineSnapshot = false
      this.resyncInFlight = null

      if (this.tokenCount > 0) {
        await this.ensureStarted(nextLifecycleId)
      }
    }

    this.restarting = run().finally(() => {
      this.restarting = null
    })

    return this.restarting
  }

  /**
   * 宿主进程换了：旧宿主上的监听已随进程消失，在新宿主上重新登记。
   * 不发 stop——新宿主没有本页的登记，发了会减掉其他页面在同一目录上的引用。
   */
  hostReplaced = () => {
    if (!this.started && !this.starting) return
    this.lifecycleId += 1
    this.started = false
    this.hasBaselineSnapshot = false
    this.resyncInFlight = null
    this.unlisten?.()
    this.unlisten = null
    if (this.tokenCount > 0) {
      void this.ensureStarted(this.lifecycleId)
      return
    }
    // Warm 池里保活的流也没了：等再次打开时重新启动
    leaveWarmPool(this)
    this.cancelPendingShutdown()
    this.scheduleEviction()
  }

  /** 设备连上了：之前因为连不上而没登记成的，现在补登记。 */
  deviceConnected = () => {
    if (this.started || this.tokenCount === 0) return
    void this.ensureStarted(this.lifecycleId)
  }

  private ensureStarted = async (lifecycleId: number) => {
    if (this.started) return
    if (this.starting) {
      await this.starting
      if (!this.isLifecycleActive(lifecycleId) || this.started) {
        return
      }
      await this.ensureStarted(lifecycleId)
      return
    }

    const start = async () => {
      if (this.stopping) {
        await this.stopping
      }
      if (!this.isLifecycleActive(lifecycleId)) {
        return
      }

      try {
        // Register with the aggregate mode at THIS moment; tokens acquired
        // while the call is in flight are reconciled by the syncBackendMode
        // pass at the end of the start sequence.
        const wantsTreeGit = this.wantsTreeGit
        const hashes = this.buildColdStartHashes(wantsTreeGit)
        const initialSnapshot = hashes
          ? await startWorkspaceStateStream(this.rootPath, wantsTreeGit, hashes)
          : await startWorkspaceStateStream(this.rootPath, wantsTreeGit)
        this.backendWantsTreeGit = wantsTreeGit
        this.streamId = initialSnapshot.stream_id
        if (!this.isLifecycleActive(lifecycleId)) {
          await stopWorkspaceStateStream(this.rootPath, wantsTreeGit).catch(
            () => {}
          )
          return
        }
        // Reset our seq baseline before applying. The backend stream is
        // brand new (or re-created after stop), so its WorkspaceStateCore
        // starts at seq=0. If the user previously visited this folder, the
        // store still holds the prior lifecycle's `state.seq` (e.g. 10),
        // and applySnapshot's `snapshot.seq < state.seq` guard would drop
        // the cold-scan payload entirely — leaving git/file tree frozen on
        // pre-restart cached data even though the disk view is fresh.
        // Symptom: after switching away while the agent commits and
        // switching back, changes still render as uncommitted forever.
        this.patchState((prev) =>
          applySnapshot({ ...prev, seq: 0 }, initialSnapshot)
        )
        this.recordSnapshotHashes(initialSnapshot, wantsTreeGit)
        this.hasBaselineSnapshot = true

        const unlisten = await subscribe<WorkspaceStateEvent>(
          "folder://workspace-state-event",
          (event) => {
            if (
              normalizeComparePath(event.root_path) !== this.normalizedRootPath
            ) {
              return
            }
            this.handleEvent(event)
          }
        )

        if (!this.isLifecycleActive(lifecycleId)) {
          unlisten()
          await stopWorkspaceStateStream(this.rootPath, wantsTreeGit).catch(
            () => {}
          )
          return
        }

        this.unlisten = unlisten
        this.started = true
        const fetched = await getWorkspaceSnapshot(
          this.rootPath,
          this.state.seq,
          WORKSPACE_PROTOCOL_VERSION
        )
        if (!this.isLifecycleActive(lifecycleId)) return
        const catchUpSnapshot = await this.applyFetchedSnapshot(fetched)
        if (!catchUpSnapshot.full) {
          for (const envelope of catchUpSnapshot.deltas) {
            this.notifyEnvelope({
              seq: envelope.seq,
              kind: envelope.kind,
              changed_paths: envelope.changed_paths ?? [],
              removed_paths: envelope.removed_paths ?? [],
            })
          }
        }
        // Tokens may have shifted the aggregate mode while the start
        // sequence was in flight — reconcile now that we're started.
        this.syncBackendMode()
      } catch (error) {
        // start 失败的原始错误要在控制台留底，否则 degraded 只剩一行字符串。
        // 目录不在（项目被删、设备未挂载）是已知状态，只标 degraded，不当错误报。
        if (!isNotFound(error)) {
          console.error(
            "[workspace-state] start failed:",
            describeError(error),
            error
          )
        }
        this.patchState((prev) => ({
          ...prev,
          health: "degraded",
          error: toErrorMessage(error),
        }))
      }
    }

    this.starting = start().finally(() => {
      this.starting = null
    })

    await this.starting
  }

  // 增量回放接不上（缺 seq、补丁对不上快照）时改拉一次整份快照。
  private applyFetchedSnapshot = async (
    snapshot: WorkspaceSnapshotResponse
  ): Promise<WorkspaceSnapshotResponse> => {
    try {
      this.patchState((prev) => applySnapshot(prev, snapshot))
      this.recordSnapshotHashes(snapshot, this.backendWantsTreeGit)
      return snapshot
    } catch {
      const full = await getWorkspaceSnapshot(
        this.rootPath,
        undefined,
        WORKSPACE_PROTOCOL_VERSION
      )
      this.patchState((prev) => applySnapshot(prev, full))
      this.recordSnapshotHashes(full, this.backendWantsTreeGit)
      return full
    }
  }

  private shutdown = async (lifecycleId: number) => {
    void lifecycleId
    this.started = false
    // Serialize with a possibly-in-flight mode transition so the final
    // stop releases the mode the backend actually holds.
    if (this.modeSync) {
      await this.modeSync.catch(() => {})
    }
    const unlisten = this.unlisten
    this.unlisten = null
    if (unlisten) {
      unlisten()
    }
    await stopWorkspaceStateStream(
      this.rootPath,
      this.backendWantsTreeGit
    ).catch(() => {})
  }

  /** 返回规范化根路径，供 Warm 池索引使用。 */
  getNormalizedRootPath = (): string => this.normalizedRootPath

  /** 从 Warm 保活池中被 LRU 淘汰或显式驱逐时立即关闭后端流。 */
  evictFromWarmPool = (): Promise<void> => {
    leaveWarmPool(this)
    this.cancelPendingShutdown()
    if (this.tokenCount !== 0) return Promise.resolve()
    return this.beginShutdown(this.lifecycleId)
  }

  /** 显式销毁无活跃订阅者的 store（例如项目被移除时），立即关闭流并释放内存。 */
  dispose = async (): Promise<void> => {
    leaveWarmPool(this)
    this.cancelPendingShutdown()
    this.cancelEviction()
    if (this.tokenCount !== 0) return
    await this.beginShutdown(this.lifecycleId)
    if (
      this.tokenCount === 0 &&
      !this.started &&
      !this.starting &&
      !this.stopping &&
      !this.unlisten
    ) {
      deleteStore(this.normalizedRootPath, this)
    }
  }

  private beginShutdown = (lifecycleId: number): Promise<void> => {
    if (this.stopping) return this.stopping
    const dispose = async () => {
      await this.shutdown(lifecycleId)
    }
    const stopping = dispose().finally(() => {
      if (this.stopping === stopping) {
        this.stopping = null
      }
      if (this.tokenCount === 0) {
        this.scheduleEviction()
      }
    })
    this.stopping = stopping
    return stopping
  }

  private cancelPendingShutdown = () => {
    if (!this.shutdownTimer) return
    clearTimeout(this.shutdownTimer)
    this.shutdownTimer = null
  }

  private scheduleShutdown = (lifecycleId: number) => {
    this.cancelPendingShutdown()
    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null
      leaveWarmPool(this)
      if (this.tokenCount !== 0) return
      void this.beginShutdown(lifecycleId)
    }, WARM_KEEP_ALIVE_MS)
  }

  private cancelEviction = () => {
    if (!this.evictionTimer) return
    clearTimeout(this.evictionTimer)
    this.evictionTimer = null
  }

  private scheduleEviction = () => {
    this.cancelEviction()
    this.evictionTimer = setTimeout(() => {
      this.evictionTimer = null
      if (this.tokenCount !== 0) return
      if (this.started || this.starting || this.stopping || this.unlisten)
        return
      deleteStore(this.normalizedRootPath, this)
    }, STORE_EVICT_DELAY_MS)
  }

  private isLifecycleCurrent = (lifecycleId: number) => {
    return this.lifecycleId === lifecycleId
  }

  private isLifecycleActive = (lifecycleId: number) => {
    return this.isLifecycleCurrent(lifecycleId) && this.tokenCount > 0
  }

  private handleEvent = (event: WorkspaceStateEvent) => {
    if (event.version !== WORKSPACE_PROTOCOL_VERSION) {
      void this.requestResync("version_mismatch")
      return
    }

    if (event.requires_resync || event.seq !== this.state.seq + 1) {
      void this.requestResync("seq_gap_or_hint")
      return
    }

    let next = this.state
    let treeMutated = false
    let gitMutated = false
    for (const delta of event.payload) {
      if (delta.kind === "tree_replace" || delta.kind === "tree_patch") {
        treeMutated = true
      } else if (delta.kind === "git_replace" || delta.kind === "git_patch") {
        gitMutated = true
      }
      const applied = applyDeltaToState(next, delta)
      if (!applied) {
        void this.requestResync("delta_not_applicable")
        return
      }
      next = applied
    }
    if (treeMutated) this.treeHash = null
    if (gitMutated) this.gitHash = null

    this.patchState(() => ({
      ...next,
      rootPath: event.root_path,
      seq: event.seq,
      version: event.version,
      health: "healthy",
      error: null,
    }))

    this.notifyEnvelope({
      seq: event.seq,
      kind: event.kind,
      changed_paths: event.changed_paths ?? [],
      removed_paths: event.removed_paths ?? [],
    })
  }

  private notifyEnvelope = (envelope: {
    seq: number
    kind: string
    changed_paths: string[]
    removed_paths?: string[]
  }) => {
    for (const listener of this.envelopeListeners) {
      try {
        listener(envelope)
      } catch (error) {
        console.error("[workspace-state] envelope listener failed", error)
      }
    }
  }

  private patchState = (
    updater:
      | WorkspaceStateView
      | ((prev: WorkspaceStateView) => WorkspaceStateView)
  ) => {
    this.state =
      typeof updater === "function"
        ? (updater as (prev: WorkspaceStateView) => WorkspaceStateView)(
            this.state
          )
        : updater
    this.emit()
  }

  private emit = () => {
    for (const listener of this.listeners) {
      listener()
    }
  }
}

// 缓存：每个工作区根路径对应的状态流 store 单例。
// 派生来源：远端 WorkspaceStateCore 推送的快照与增量事件。
// 失效方：无活跃订阅者进入 Warm 池后，超出 MAX_WARM_STORES、空闲超过 WARM_KEEP_ALIVE_MS、
// 或调用 evictWorkspaceStateStore / store.dispose 时关闭流并按 STORE_EVICT_DELAY_MS 回收。
const stores = new Map<string, WorkspaceStateStore>()

// 缓存：当前处于 Warm 态（无活跃订阅者但仍保活后端流）的 store LRU 队列（队头最旧、队尾最新）。
// 派生来源：由 WorkspaceStateStore.release 在 tokenCount 归零时迁入。
// 失效方：store.acquire 切回 Active、超出 MAX_WARM_STORES 触发 LRU 淘汰、
// WARM_KEEP_ALIVE_MS 到期关闭，或显式 evictWorkspaceStateStore。
const warmStores = new Map<string, WorkspaceStateStore>()

function enterWarmPool(store: WorkspaceStateStore) {
  const key = store.getNormalizedRootPath()
  warmStores.delete(key)
  warmStores.set(key, store)
  while (warmStores.size > MAX_WARM_STORES) {
    const oldest = warmStores.entries().next().value
    if (!oldest) break
    const [oldestKey, oldestStore] = oldest
    warmStores.delete(oldestKey)
    void oldestStore.evictFromWarmPool()
  }
}

function leaveWarmPool(store: WorkspaceStateStore) {
  const key = store.getNormalizedRootPath()
  if (warmStores.get(key) === store) {
    warmStores.delete(key)
  }
}

function deleteStore(normalizedRootPath: string, store: WorkspaceStateStore) {
  leaveWarmPool(store)
  const current = stores.get(normalizedRootPath)
  if (current === store) {
    stores.delete(normalizedRootPath)
  }
}

function storesOn(deviceId: number): WorkspaceStateStore[] {
  return [...stores.values()].filter(
    (store) => deviceOf(store.rootPath) === deviceId
  )
}

// 两个事件都只影响登记在那台宿主上的目录：本机宿主换了，对方设备上的登记还在，重登会多占一份引用
subscribeLocalAppEvent(({ event, payload }) => {
  if (event === HOST_REPLACED_EVENT) {
    for (const store of storesOn(0)) store.hostReplaced()
  } else if (event === HOST_EVENTS_LOST_EVENT) {
    const deviceId = (payload as { deviceId?: number } | undefined)?.deviceId
    for (const store of storesOn(deviceId ?? 0)) {
      void store.requestResync("events_lost")
    }
  }
})

watchDeviceLines(() => {
  for (const store of stores.values()) {
    const deviceId = deviceOf(store.rootPath)
    if (deviceId > 0 && deviceLineState(deviceId)?.open) store.deviceConnected()
  }
})

/** 显式驱逐指定工作区的无订阅 store，立即关闭后端流并释放缓存。 */
export function evictWorkspaceStateStore(rootPath: string): Promise<void> {
  const normalized = normalizeComparePath(rootPath)
  const existing = stores.get(normalized)
  if (!existing) return Promise.resolve()
  return existing.dispose()
}

function getStore(rootPath: string): WorkspaceStateStore {
  const normalized = normalizeComparePath(rootPath)
  const existing = stores.get(normalized)
  if (existing) return existing

  const created = new WorkspaceStateStore(rootPath)
  stores.set(normalized, created)
  return created
}

export type { WorkspaceStateStore }

// Imperative access to a per-root refcounted store singleton, for callers
// that manage several roots at once (open files and expanded directories).
// Callers MUST pair acquire()/release() — the same refcount that keeps the
// aux panel's backend stream alive.
// Client-only: never call during SSR/prerender (stores start backend
// streams); call from effects.
export function getWorkspaceStateStore(rootPath: string): WorkspaceStateStore {
  return getStore(rootPath)
}

export function useWorkspaceStateStore(
  rootPath: string | null,
  mode: WorkspaceWatchMode = "full"
): WorkspaceStateResult {
  const store = useMemo(() => {
    if (!rootPath) return null
    return getStore(rootPath)
  }, [rootPath])

  useEffect(() => {
    if (!store || !rootPath) return
    const token = store.acquire(mode)

    return () => {
      store.release(token)
    }
  }, [rootPath, store, mode])

  const subscribeToStore = useCallback(
    (onStoreChange: () => void) => {
      if (!store) return () => {}
      return store.subscribe(onStoreChange)
    },
    [store]
  )

  const getSnapshot = useCallback(() => {
    if (!store) return EMPTY_STATE
    return store.getSnapshot()
  }, [store])

  const snapshot = useSyncExternalStore(
    subscribeToStore,
    getSnapshot,
    getSnapshot
  )

  const requestResync = useCallback(
    async (reason?: string) => {
      if (!store) return
      await store.requestResync(reason)
    },
    [store]
  )

  const restart = useCallback(async () => {
    if (!store) return
    await store.restart()
  }, [store])

  const subscribeEnvelopes = useCallback(
    (listener: WorkspaceEnvelopeListener) => {
      if (!store) return () => {}
      return store.subscribeEnvelopes(listener)
    },
    [store]
  )

  if (!rootPath) {
    return {
      ...EMPTY_STATE,
      requestResync,
      restart,
      subscribeEnvelopes,
    }
  }

  return {
    ...snapshot,
    requestResync,
    restart,
    subscribeEnvelopes,
  }
}
