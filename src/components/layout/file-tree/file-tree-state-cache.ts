import type { FileTreeNode } from "@/lib/types"
import { normalizeComparePath } from "@/components/layout/file-tree/path-utils"

export const MAX_CACHED_FILE_TREE_PROJECTS = 4

export interface CachedFileTreeState {
  expandedPaths: Set<string>
  lazyLoadedChildrenByPath: Map<string, FileTreeNode[]>
}

/**
 * 缓存：按工作区根路径保存文件树展开态（expandedPaths）与懒加载深层子节点（lazyLoadedChildrenByPath）的有界 LRU 缓存。
 * 派生来源：用户展开操作与 getFileTree 懒加载响应。
 * 失效方：显式刷新（fetchTree）、对应目录的 workspace-state 变更事件，或超过 MAX_CACHED_FILE_TREE_PROJECTS 时按 LRU 淘汰。
 */
export class FileTreeStateCache {
  private readonly maxEntries: number
  private readonly entries = new Map<string, CachedFileTreeState>()

  constructor(maxEntries: number = MAX_CACHED_FILE_TREE_PROJECTS) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  get size(): number {
    return this.entries.size
  }

  has(folderPath: string): boolean {
    const key = normalizeComparePath(folderPath)
    return key.length > 0 && this.entries.has(key)
  }

  get(folderPath: string): CachedFileTreeState | undefined {
    const key = normalizeComparePath(folderPath)
    if (!key) return undefined
    const existing = this.entries.get(key)
    if (!existing) return undefined
    // 命中后刷新 LRU 顺序（队尾为最近访问）。
    this.entries.delete(key)
    this.entries.set(key, existing)
    return {
      expandedPaths: new Set(existing.expandedPaths),
      lazyLoadedChildrenByPath: new Map(existing.lazyLoadedChildrenByPath),
    }
  }

  save(folderPath: string, state: CachedFileTreeState): void {
    const key = normalizeComparePath(folderPath)
    if (!key) return
    this.entries.delete(key)
    this.entries.set(key, {
      expandedPaths: new Set(state.expandedPaths),
      lazyLoadedChildrenByPath: new Map(state.lazyLoadedChildrenByPath),
    })
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  invalidateLazyChildren(
    folderPath: string,
    dirPaths?: Iterable<string>
  ): void {
    const key = normalizeComparePath(folderPath)
    if (!key) return
    const existing = this.entries.get(key)
    if (!existing) return
    if (!dirPaths) {
      existing.lazyLoadedChildrenByPath.clear()
      return
    }
    for (const dirPath of dirPaths) {
      existing.lazyLoadedChildrenByPath.delete(normalizeComparePath(dirPath))
    }
  }

  delete(folderPath: string): void {
    const key = normalizeComparePath(folderPath)
    if (!key) return
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }
}

// 模块级单例：跨工作区切换与侧栏切换复用文件树展开态与懒加载结果。
// 派生来源：FileTreeTab 运行期展开态与 getFileTree 懒加载响应。
// 失效方：FileTreeTab 手动刷新（fetchTree）、workspace-state 目录变更事件，以及 4 项目 LRU 上限淘汰。
export const fileTreeStateCache = new FileTreeStateCache(
  MAX_CACHED_FILE_TREE_PROJECTS
)
