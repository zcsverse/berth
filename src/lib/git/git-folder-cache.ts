import { gitLog, gitStatus } from "@/lib/api"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import type { GitLogResult, GitStatusEntry } from "@/lib/types"

export const GIT_FOLDER_CACHE_TTL_MS = 60_000

type CacheEntry<T> = {
  at: number
  value: Promise<T>
  /** 最近一次已解析成功的快照，供切回工作区时 SWR 同步首帧展示。 */
  resolved?: T
}

export interface GitLogCacheArgs {
  limit?: number
  branch?: string
  remote?: string
  skip?: number
  author?: string
  allBranches?: boolean
  withFiles?: boolean
}

// 缓存：按工作区路径与参数缓存 gitStatus / gitLog 查询结果与同步快照。
// 派生来源：后端 gitStatus / gitLog RPC 响应。
// 失效方：invalidateGitFolderCache（显式 Git 操作、workspace-state Git 变更事件、手动刷新）、
// GIT_FOLDER_CACHE_TTL_MS 软超时重校验，以及 backend-scoped-store-reset。
const statusCache = new Map<string, CacheEntry<GitStatusEntry[]>>()
const logCache = new Map<string, CacheEntry<GitLogResult>>()

function buildStatusKey(path: string, showAllUntracked?: boolean): string {
  return `${path}\u0000${showAllUntracked ? "1" : "0"}`
}

function buildLogKey(path: string, args: GitLogCacheArgs = {}): string {
  return `${path}\u0000${JSON.stringify([
    args.limit ?? null,
    args.branch ?? null,
    args.remote ?? null,
    args.skip ?? null,
    args.author ?? null,
    args.allBranches ?? null,
    args.withFiles ?? null,
  ])}`
}

function getOrLoad<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  load: () => Promise<T>,
  force?: boolean
): Promise<T> {
  const now = Date.now()
  const hit = cache.get(key)
  if (!force && hit && now - hit.at < GIT_FOLDER_CACHE_TTL_MS) return hit.value
  const entry: CacheEntry<T> = {
    at: now,
    value: Promise.resolve() as unknown as Promise<T>,
    resolved: hit?.resolved,
  }
  const value = load()
    .then((result) => {
      if (cache.get(key) === entry) {
        entry.resolved = result
      }
      return result
    })
    .catch((error: unknown) => {
      if (cache.get(key) === entry) cache.delete(key)
      throw error
    })
  entry.value = value
  cache.set(key, entry)
  return value
}

function deleteKeysWithPrefix(cache: Map<string, unknown>, prefix: string) {
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key)
  }
}

export function invalidateGitFolderCache(path?: string): void {
  if (!path) {
    statusCache.clear()
    logCache.clear()
    return
  }
  const prefix = `${path}\u0000`
  deleteKeysWithPrefix(statusCache, prefix)
  deleteKeysWithPrefix(logCache, prefix)
}

/** 同步读取最近一次已解析成功的 gitStatus 快照（供 SWR 立即展示）。 */
export function peekCachedGitStatus(
  path: string,
  showAllUntracked?: boolean
): GitStatusEntry[] | undefined {
  return statusCache.get(buildStatusKey(path, showAllUntracked))?.resolved
}

export function loadCachedGitStatus(
  path: string,
  showAllUntracked?: boolean,
  options?: { force?: boolean }
): Promise<GitStatusEntry[]> {
  const key = buildStatusKey(path, showAllUntracked)
  return getOrLoad(
    statusCache,
    key,
    () => gitStatus(path, showAllUntracked),
    options?.force
  )
}

/** 同步读取最近一次已解析成功的 gitLog 快照（供切回项目时 SWR 立即展示，避免骨架屏闪烁）。 */
export function peekCachedGitLog(
  path: string,
  args: GitLogCacheArgs = {}
): GitLogResult | undefined {
  return logCache.get(buildLogKey(path, args))?.resolved
}

export function loadCachedGitLog(
  path: string,
  args: GitLogCacheArgs = {},
  options?: { force?: boolean }
): Promise<GitLogResult> {
  const key = buildLogKey(path, args)
  return getOrLoad(
    logCache,
    key,
    () =>
      gitLog(
        path,
        args.limit,
        args.branch,
        args.remote,
        args.skip,
        args.author,
        args.allBranches,
        args.withFiles
      ),
    options?.force
  )
}

registerBackendScopedStoreReset(() => invalidateGitFolderCache())
