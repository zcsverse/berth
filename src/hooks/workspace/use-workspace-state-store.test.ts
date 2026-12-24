import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  applyDeltaToState,
  evictWorkspaceStateStore,
  getWorkspaceStateStore,
  MAX_WARM_STORES,
  WARM_KEEP_ALIVE_MS,
  type WorkspaceStateView,
} from "@/hooks/workspace/use-workspace-state-store"
import * as api from "@/lib/api"
import {
  emitAppEvent,
  HOST_EVENTS_LOST_EVENT,
  HOST_REPLACED_EVENT,
} from "@/lib/desktop/platform"
import * as platform from "@/lib/platform"
import { boundedDeviceReplica } from "@/lib/replica/bounded-device-replica"
import type {
  FileTreeNode,
  WorkspaceDelta,
  WorkspaceStateEvent,
} from "@/lib/types"

// Token-set state machine for the per-root workspace stream store:
// full/paths subscription modes, upgrade/downgrade transitions against the
// backend, idempotent release, and the shutdown-grace lifecycle. Each test
// uses a unique root path — stores are module-level singletons.

vi.mock("@/lib/api", () => ({
  startWorkspaceStateStream: vi.fn(),
  stopWorkspaceStateStream: vi.fn(),
  getWorkspaceSnapshot: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async () => () => {}),
}))

const line = vi.hoisted(() => ({
  open: new Set<number>(),
  watchers: new Set<() => void>(),
}))
vi.mock("@/lib/transport/device", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport/device")>()),
  deviceLineState: (id: number) => ({ open: line.open.has(id), error: null }),
  watchDeviceLines: (watcher: () => void) => {
    line.watchers.add(watcher)
    return () => line.watchers.delete(watcher)
  },
}))

const mockedApi = api as unknown as {
  startWorkspaceStateStream: ReturnType<typeof vi.fn>
  stopWorkspaceStateStream: ReturnType<typeof vi.fn>
  getWorkspaceSnapshot: ReturnType<typeof vi.fn>
}

function fullSnapshot(rootPath: string, seq = 0) {
  return {
    root_path: rootPath,
    seq,
    version: 1,
    full: true,
    tree_snapshot: [],
    git_snapshot: [],
    deltas: [],
    degraded: false,
    is_git_repo: true,
  }
}

// Drain resolved promises + due timers deterministically.
const drain = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
  boundedDeviceReplica.clearAll()
  mockedApi.startWorkspaceStateStream.mockReset()
  mockedApi.stopWorkspaceStateStream.mockReset()
  mockedApi.getWorkspaceSnapshot.mockReset()
  mockedApi.startWorkspaceStateStream.mockImplementation((rootPath: string) =>
    Promise.resolve(fullSnapshot(rootPath))
  )
  mockedApi.stopWorkspaceStateStream.mockResolvedValue(undefined)
  mockedApi.getWorkspaceSnapshot.mockImplementation((rootPath: string) =>
    Promise.resolve(fullSnapshot(rootPath))
  )
})

afterEach(() => {
  vi.useRealTimers()
})

describe("workspace state store full/paths token machine", () => {
  it("registers a paths-only subscription without tree/git scanning", async () => {
    const store = getWorkspaceStateStore("/machine/t1")
    const token = store.acquire("paths")
    await drain()

    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledTimes(1)
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledWith(
      "/machine/t1",
      false
    )

    store.release(token)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledWith(
      "/machine/t1",
      false
    )
  })

  it("upgrades paths→full by adding the full ref BEFORE releasing the paths ref", async () => {
    const store = getWorkspaceStateStore("/machine/t2")
    const pathsToken = store.acquire("paths")
    await drain()
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenLastCalledWith(
      "/machine/t2",
      false
    )

    const fullToken = store.acquire("full")
    await drain()

    expect(mockedApi.startWorkspaceStateStream).toHaveBeenLastCalledWith(
      "/machine/t2",
      true
    )
    // The old paths ref is released only after the full ref registered —
    // the backend refcount never touched zero (no teardown mid-upgrade).
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledTimes(1)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledWith(
      "/machine/t2",
      false
    )
    const startOrder =
      mockedApi.startWorkspaceStateStream.mock.invocationCallOrder[1]
    const stopOrder =
      mockedApi.stopWorkspaceStateStream.mock.invocationCallOrder[0]
    expect(startOrder).toBeLessThan(stopOrder)

    store.release(fullToken)
    store.release(pathsToken)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
  })

  it("downgrades full→paths on last full release, keeping the stream alive", async () => {
    const store = getWorkspaceStateStore("/machine/t3")
    const fullToken = store.acquire("full")
    await drain()
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenLastCalledWith(
      "/machine/t3",
      true
    )
    const pathsToken = store.acquire("paths")
    await drain()

    store.release(fullToken)
    await drain()

    // Transition: re-register as paths, release the full ref.
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenLastCalledWith(
      "/machine/t3",
      false
    )
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledTimes(1)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledWith(
      "/machine/t3",
      true
    )

    // The stream survives: no shutdown while the paths token remains.
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledTimes(1)

    store.release(pathsToken)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledTimes(2)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenLastCalledWith(
      "/machine/t3",
      false
    )
  })

  it("treats a duplicate release as a no-op (StrictMode-safe)", async () => {
    const store = getWorkspaceStateStore("/machine/t4")
    const first = store.acquire("paths")
    const second = store.acquire("paths")
    await drain()

    store.release(first)
    store.release(first)
    store.release(first)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)

    // `second` still holds the stream — the duplicate releases must not
    // have driven the token count to zero.
    expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()

    store.release(second)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledTimes(1)
  })

  it("re-acquiring within the shutdown grace reuses the stream and resyncs", async () => {
    const store = getWorkspaceStateStore("/machine/t5")
    const token = store.acquire("paths")
    await drain()
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledTimes(1)
    const snapshotCallsAfterStart =
      mockedApi.getWorkspaceSnapshot.mock.calls.length

    store.release(token)
    await vi.advanceTimersByTimeAsync(300)

    const token2 = store.acquire("paths")
    await vi.advanceTimersByTimeAsync(700)

    // No stop, no second start — the grace window kept the stream.
    expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledTimes(1)
    // Events during the ref-less window may have been dropped — the store
    // must pull a catch-up snapshot.
    expect(mockedApi.getWorkspaceSnapshot.mock.calls.length).toBeGreaterThan(
      snapshotCallsAfterStart
    )

    store.release(token2)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
  })

  it("reconciles a full token acquired while the initial paths start is in flight", async () => {
    let resolveStart: ((value: unknown) => void) | null = null
    mockedApi.startWorkspaceStateStream.mockImplementationOnce(
      () => new Promise((resolve) => (resolveStart = resolve))
    )

    const store = getWorkspaceStateStore("/machine/t6")
    const pathsToken = store.acquire("paths")
    // Start call is pending; a full subscriber joins meanwhile.
    const fullToken = store.acquire("full")

    resolveStart!(fullSnapshot("/machine/t6"))
    await drain()
    await drain()

    // The post-start reconciliation upgraded the subscription to full.
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenLastCalledWith(
      "/machine/t6",
      true
    )
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledWith(
      "/machine/t6",
      false
    )

    store.release(fullToken)
    store.release(pathsToken)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
  })
})

describe("host replacement", () => {
  it("re-registers active directories on the new host without sending stop", async () => {
    const store = getWorkspaceStateStore("/host/active")
    const token = store.acquire("full")
    await drain()
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledTimes(1)

    void emitAppEvent(HOST_REPLACED_EVENT)
    await drain()

    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledTimes(2)
    expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()
    expect(store.getSnapshot().health).toBe("healthy")

    store.release(token)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledTimes(1)
  })

  it("starts a warm directory afresh when it is opened again", async () => {
    const store = getWorkspaceStateStore("/host/warm")
    const token = store.acquire("full")
    await drain()
    store.release(token)
    mockedApi.startWorkspaceStateStream.mockClear()

    void emitAppEvent(HOST_REPLACED_EVENT)
    await drain()
    expect(mockedApi.startWorkspaceStateStream).not.toHaveBeenCalled()

    const again = store.acquire("full")
    await drain()
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledTimes(1)
    expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()
    store.release(again)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
  })

  it("pulls the state once when events were lost", async () => {
    const store = getWorkspaceStateStore("/host/lost")
    const token = store.acquire("full")
    await drain()
    mockedApi.getWorkspaceSnapshot.mockClear()

    void emitAppEvent(HOST_EVENTS_LOST_EVENT)
    await drain()

    // 其他用例留下的 store 也会补拉，只看本目录
    expect(
      mockedApi.getWorkspaceSnapshot.mock.calls.filter(
        ([root]) => root === "/host/lost"
      )
    ).toHaveLength(1)
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledTimes(1)
    store.release(token)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
  })
})

describe("directories on another device", () => {
  const root = (name: string) => `berth-device://4/srv/${name}`
  const startsOf = (path: string) =>
    mockedApi.startWorkspaceStateStream.mock.calls.filter(
      ([called]) => called === path
    ).length
  const lineChanged = (open: boolean) => {
    if (open) line.open.add(4)
    else line.open.delete(4)
    for (const watcher of line.watchers) watcher()
  }

  it("registers once the device connects after failing at launch", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
    mockedApi.startWorkspaceStateStream.mockRejectedValueOnce(
      Object.assign(new Error("device.notConnected"), {
        code: "device.notConnected",
      })
    )
    const store = getWorkspaceStateStore(root("launch"))
    const token = store.acquire("full")
    await drain()
    expect(store.getSnapshot().health).toBe("degraded")

    lineChanged(false)
    await drain()
    expect(startsOf(root("launch"))).toBe(1)

    lineChanged(true)
    await drain()
    expect(startsOf(root("launch"))).toBe(2)
    expect(store.getSnapshot().health).toBe("healthy")

    // 已登记的不重复登记
    lineChanged(true)
    await drain()
    expect(startsOf(root("launch"))).toBe(2)
    store.release(token)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
    errorLog.mockRestore()
  })

  it("re-registers only when that device lost the registration", async () => {
    const store = getWorkspaceStateStore(root("reset"))
    const token = store.acquire("full")
    await drain()

    // 登记还在：只补拉
    void emitAppEvent(HOST_EVENTS_LOST_EVENT, { deviceId: 4 })
    await drain()
    expect(startsOf(root("reset"))).toBe(1)

    // 对方重启过：登记没了
    mockedApi.getWorkspaceSnapshot.mockRejectedValueOnce({
      code: "not_found",
      message: "Workspace stream is not running for this root",
    })
    void emitAppEvent(HOST_EVENTS_LOST_EVENT, { deviceId: 4 })
    await drain()
    expect(startsOf(root("reset"))).toBe(2)
    expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()
    expect(store.getSnapshot().health).toBe("healthy")

    // 本机宿主换了不影响对方设备上的登记
    void emitAppEvent(HOST_REPLACED_EVENT)
    await drain()
    expect(startsOf(root("reset"))).toBe(2)
    store.release(token)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
  })
})

it("re-registers when the restarted device already has its own stream at the same seq", async () => {
  const path = "berth-device://4/srv/shared"
  const store = getWorkspaceStateStore(path)
  mockedApi.startWorkspaceStateStream.mockResolvedValueOnce({
    ...fullSnapshot(path, 1),
    stream_id: "old",
  })
  mockedApi.getWorkspaceSnapshot.mockResolvedValueOnce({
    ...fullSnapshot(path, 1),
    stream_id: "old",
  })
  const token = store.acquire("full")
  await drain()

  const added = { kind: "file", name: "new.txt", path: "new.txt" }
  const restarted = {
    ...fullSnapshot(path, 1),
    stream_id: "new",
    tree_snapshot: [added],
  }
  mockedApi.startWorkspaceStateStream.mockResolvedValueOnce(restarted)
  mockedApi.getWorkspaceSnapshot.mockResolvedValue({
    ...restarted,
    full: false,
    tree_snapshot: null,
    git_snapshot: null,
  })
  void emitAppEvent(HOST_EVENTS_LOST_EVENT, { deviceId: 4 })
  await drain()

  expect(store.getSnapshot().tree).toEqual([added])
  expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()
  store.release(token)
  await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
})

it("does not resync a directory whose stream failed to start", async () => {
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    mockedApi.startWorkspaceStateStream.mockRejectedValueOnce({
      code: "not_found",
      message: "Folder does not exist",
    })
    const store = getWorkspaceStateStore("/machine/missing")
    const token = store.acquire("paths")
    await drain()
    await store.requestResync("manual_refresh")
    expect(mockedApi.getWorkspaceSnapshot).not.toHaveBeenCalled()
    expect(store.getSnapshot().health).toBe("degraded")
    store.release(token)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
  } finally {
    errorLog.mockRestore()
  }
})

describe("workspace state store warm keep-alive pool", () => {
  it("AC-001: 切走 10 秒后切回复用 Warm 流，不触发 stop 或二次 start", async () => {
    const store = getWorkspaceStateStore("/warm/ac001")
    const token = store.acquire("full")
    await drain()
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledTimes(1)

    store.release(token)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()

    const token2 = store.acquire("full")
    await drain()
    expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()
    expect(mockedApi.startWorkspaceStateStream).toHaveBeenCalledTimes(1)

    store.release(token2)
    await evictWorkspaceStateStore("/warm/ac001")
  })

  it("AC-002: 连续切走超过 MAX_WARM_STORES 个项目时立即按 LRU 淘汰最早的 Warm 流", async () => {
    expect(MAX_WARM_STORES).toBe(3)
    const roots = ["/warm/p1", "/warm/p2", "/warm/p3", "/warm/p4"]
    const stores = roots.map((r) => getWorkspaceStateStore(r))
    const tokens = stores.map((s) => s.acquire("full"))
    await drain()

    // 依次释放前 3 个项目，均保持 Warm，不触发关闭
    for (let i = 0; i < MAX_WARM_STORES; i += 1) {
      stores[i].release(tokens[i])
    }
    await drain()
    expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()

    // 释放第 4 个项目，超出 MAX_WARM_STORES，立即淘汰最早的 /warm/p1
    stores[3].release(tokens[3])
    await drain()
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledTimes(1)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledWith(
      "/warm/p1",
      true
    )

    for (const root of roots) {
      await evictWorkspaceStateStore(root)
    }
  })

  it("AC-003: 空闲超过 WARM_KEEP_ALIVE_MS 后自动关闭流并在后续回收 store 实例", async () => {
    const store = getWorkspaceStateStore("/warm/ac003")
    const token = store.acquire("full")
    await drain()

    store.release(token)
    // 未到期前保持存活
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS - 1_000)
    expect(mockedApi.stopWorkspaceStateStream).not.toHaveBeenCalled()

    // 超过 WARM_KEEP_ALIVE_MS 后关闭流
    await vi.advanceTimersByTimeAsync(1_500)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledTimes(1)
    expect(mockedApi.stopWorkspaceStateStream).toHaveBeenCalledWith(
      "/warm/ac003",
      true
    )

    // 超过 STORE_EVICT_DELAY_MS（120s）后从内存缓存回收
    await vi.advanceTimersByTimeAsync(125_000)
    const recreated = getWorkspaceStateStore("/warm/ac003")
    expect(recreated).not.toBe(store)
    await evictWorkspaceStateStore("/warm/ac003")
  })
})

const file = (path: string): FileTreeNode => ({
  kind: "file",
  name: path.split("/").pop()!,
  path,
})
const dir = (path: string, children: FileTreeNode[]): FileTreeNode => ({
  kind: "dir",
  name: path.split("/").pop()!,
  path,
  children,
  isRepo: false,
})
const view = (
  tree: FileTreeNode[],
  git: WorkspaceStateView["git"] = []
): WorkspaceStateView => ({
  rootPath: "/p",
  seq: 0,
  version: 2,
  health: "healthy",
  tree,
  git,
  error: null,
  degraded: false,
  isGitRepo: true,
})

describe("workspace state patches", () => {
  it("applies a tree patch by path without mutating the previous tree", () => {
    const tree = [
      dir("docs", [file("docs/a.md"), file("docs/c.md")]),
      dir("src", [dir("src/lib", []), file("src/main.rs")]),
      file("README.md"),
      file("z.txt"),
    ]
    const before = JSON.stringify(tree)
    const next = applyDeltaToState(view(tree), {
      kind: "tree_patch",
      removals: ["docs/c.md", "z.txt"],
      upserts: [
        { parent: "docs", index: 1, node: file("docs/b.md") },
        { parent: "src/lib", index: 0, node: file("src/lib/mod.rs") },
        { parent: "", index: 3, node: file("y.txt") },
      ],
    })
    expect(next?.tree).toEqual([
      dir("docs", [file("docs/a.md"), file("docs/b.md")]),
      dir("src", [
        dir("src/lib", [file("src/lib/mod.rs")]),
        file("src/main.rs"),
      ]),
      file("README.md"),
      file("y.txt"),
    ])
    expect(JSON.stringify(tree)).toBe(before)
  })

  it("keeps order when a replaced entry moves behind an insert", () => {
    // 验收反例：`rmdir a && touch a && mkdir l`，宿主发 l@1、a@2。
    const next = applyDeltaToState(view([dir("a", []), dir("k", [])]), {
      kind: "tree_patch",
      removals: [],
      upserts: [
        { parent: "", index: 1, node: dir("l", []) },
        { parent: "", index: 2, node: file("a") },
      ],
    })
    expect(next?.tree).toEqual([dir("k", []), dir("l", []), file("a")])
  })

  it("applies a git patch in place", () => {
    const entry = (path: string, status: string) => ({
      path,
      status,
      additions: 1,
      deletions: 0,
    })
    const next = applyDeltaToState(
      view([], [entry("a.rs", "M"), entry("b.rs", "M"), entry("c.rs", "A")]),
      {
        kind: "git_patch",
        removals: ["c.rs"],
        upserts: [
          { index: 1, entry: entry("b.rs", "D") },
          { index: 2, entry: entry("bb.rs", "??") },
        ],
      }
    )
    expect(next?.git).toEqual([
      entry("a.rs", "M"),
      entry("b.rs", "D"),
      entry("bb.rs", "??"),
    ])
  })

  it("returns null for a patch that does not fit or an unknown kind", () => {
    expect(
      applyDeltaToState(view([file("a")]), {
        kind: "tree_patch",
        removals: ["missing"],
        upserts: [],
      })
    ).toBeNull()
    expect(
      applyDeltaToState(view([]), {
        kind: "future_kind",
      } as unknown as WorkspaceDelta)
    ).toBeNull()
  })
})

describe("workspace state events that cannot be applied", () => {
  async function startWithHandler(rootPath: string) {
    let handler: ((event: WorkspaceStateEvent) => void) | undefined
    vi.mocked(platform.subscribe).mockImplementation(async (_name, cb) => {
      handler = cb as (event: WorkspaceStateEvent) => void
      return () => {}
    })
    const store = getWorkspaceStateStore(rootPath)
    const token = store.acquire("full")
    await drain()
    mockedApi.getWorkspaceSnapshot.mockClear()
    const event = (
      patch: Partial<WorkspaceStateEvent>
    ): WorkspaceStateEvent => ({
      root_path: rootPath,
      seq: 1,
      version: 2,
      kind: "fs_delta",
      payload: [],
      requires_resync: false,
      changed_paths: [],
      ...patch,
    })
    return {
      store,
      token,
      emit: (e: WorkspaceStateEvent) => handler!(e),
      event,
    }
  }

  it("resyncs on an unknown delta kind and on a version mismatch", async () => {
    const { store, token, emit, event } =
      await startWithHandler("/machine/patch")
    emit(
      event({ payload: [{ kind: "future_kind" } as unknown as WorkspaceDelta] })
    )
    await drain()
    expect(mockedApi.getWorkspaceSnapshot).toHaveBeenCalledWith(
      "/machine/patch",
      0,
      2
    )
    mockedApi.getWorkspaceSnapshot.mockClear()
    emit(event({ version: 1 }))
    await drain()
    expect(mockedApi.getWorkspaceSnapshot).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot().health).toBe("healthy")
    store.release(token)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
  })

  it("falls back to a full snapshot when a replayed patch does not fit", async () => {
    const { store, token } = await startWithHandler("/machine/replay")
    const root = "/machine/replay"
    mockedApi.getWorkspaceSnapshot
      .mockResolvedValueOnce({
        ...fullSnapshot(root, 1),
        full: false,
        deltas: [
          {
            seq: 1,
            kind: "fs_delta",
            payload: [{ kind: "tree_patch", removals: ["gone"], upserts: [] }],
            requires_resync: false,
          },
        ],
      })
      .mockResolvedValueOnce({
        ...fullSnapshot(root, 1),
        tree_snapshot: [file("fresh")],
      })
    await store.requestResync("test")
    expect(mockedApi.getWorkspaceSnapshot).toHaveBeenLastCalledWith(
      root,
      undefined,
      2
    )
    expect(store.getSnapshot().tree).toEqual([file("fresh")])
    expect(store.getSnapshot().health).toBe("healthy")
    store.release(token)
    await vi.advanceTimersByTimeAsync(WARM_KEEP_ALIVE_MS + 100)
  })

  it("AC-B10: 冷启动携带本地镜像 treeHash/gitHash，命中 unchanged 时保留本地文件树", async () => {
    const root = "/remote/digest-handshake"
    const cachedTree = [file("README.md"), file("src/main.ts")]
    const cachedGit = [
      { path: "src/main.ts", status: "M", additions: 3, deletions: 1 },
    ]

    mockedApi.startWorkspaceStateStream.mockResolvedValueOnce({
      ...fullSnapshot(root, 1),
      tree_snapshot: cachedTree,
      git_snapshot: cachedGit,
      tree_hash: "tree-hash-v1",
      git_hash: "git-hash-v1",
    })
    mockedApi.getWorkspaceSnapshot.mockResolvedValueOnce({
      ...fullSnapshot(root, 1),
      full: false,
      tree_snapshot: null,
      git_snapshot: null,
      deltas: [],
    })

    const store1 = getWorkspaceStateStore(root)
    const token1 = store1.acquire("full")
    await drain()
    expect(store1.getSnapshot().tree).toEqual(cachedTree)
    expect(store1.getSnapshot().git).toEqual(cachedGit)

    // 模拟 Warm 池淘汰 / 客户端重启（驱逐内存 store）
    store1.release(token1)
    await evictWorkspaceStateStore(root)

    // 重开后：从本地有界镜像 0ms 还原文件树与 git，并携带 treeHash/gitHash 握手
    mockedApi.startWorkspaceStateStream.mockResolvedValueOnce({
      ...fullSnapshot(root, 0),
      tree_snapshot: null,
      git_snapshot: null,
      tree_hash: "tree-hash-v1",
      git_hash: "git-hash-v1",
      tree_unchanged: true,
      git_unchanged: true,
    })
    mockedApi.getWorkspaceSnapshot.mockResolvedValueOnce({
      ...fullSnapshot(root, 0),
      full: false,
      tree_snapshot: null,
      git_snapshot: null,
      deltas: [],
    })

    const store2 = getWorkspaceStateStore(root)
    // 0ms 即呈现本地镜像中的文件树与 git 状态
    expect(store2.getSnapshot().tree).toEqual(cachedTree)
    expect(store2.getSnapshot().git).toEqual(cachedGit)

    const token2 = store2.acquire("full")
    await drain()

    expect(mockedApi.startWorkspaceStateStream).toHaveBeenLastCalledWith(
      root,
      true,
      { treeHash: "tree-hash-v1", gitHash: "git-hash-v1" }
    )
    // 远端返回 tree_unchanged/git_unchanged 且正文为 null 时，完整保留本地树与 git
    expect(store2.getSnapshot().tree).toEqual(cachedTree)
    expect(store2.getSnapshot().git).toEqual(cachedGit)

    store2.release(token2)
    await evictWorkspaceStateStore(root)
  })
})
