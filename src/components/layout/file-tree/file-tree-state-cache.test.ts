import { describe, expect, it } from "vitest"
import {
  FileTreeStateCache,
  MAX_CACHED_FILE_TREE_PROJECTS,
} from "@/components/layout/file-tree/file-tree-state-cache"
import type { FileTreeNode } from "@/lib/types"

const fileNode = (path: string): FileTreeNode => ({
  kind: "file",
  name: path.split("/").pop() ?? path,
  path,
})

describe("FileTreeStateCache", () => {
  it("AC-004: 切走再切回同一项目时保留展开态与懒加载子节点且返回隔离副本", () => {
    const cache = new FileTreeStateCache()
    const expanded = new Set(["src", "src/components", "src/components/deep"])
    const lazy = new Map<string, FileTreeNode[]>([
      ["src/components/deep", [fileNode("src/components/deep/item.ts")]],
    ])

    cache.save("/projects/a", {
      expandedPaths: expanded,
      lazyLoadedChildrenByPath: lazy,
    })

    // 修改原始集合不会污染已保存缓存
    expanded.clear()
    lazy.clear()

    // 切到项目 B
    cache.save("/projects/b", {
      expandedPaths: new Set(["docs"]),
      lazyLoadedChildrenByPath: new Map(),
    })

    // 切回项目 A
    const restored = cache.get("/projects/a")
    expect(restored).toBeDefined()
    expect(Array.from(restored!.expandedPaths)).toEqual([
      "src",
      "src/components",
      "src/components/deep",
    ])
    expect(
      restored!.lazyLoadedChildrenByPath.get("src/components/deep")
    ).toEqual([fileNode("src/components/deep/item.ts")])
  })

  it("AC-005: 超过 4 个项目时按 LRU 自动淘汰最久未访问项目", () => {
    expect(MAX_CACHED_FILE_TREE_PROJECTS).toBe(4)
    const cache = new FileTreeStateCache(MAX_CACHED_FILE_TREE_PROJECTS)

    for (const name of ["p1", "p2", "p3", "p4"]) {
      cache.save(`/projects/${name}`, {
        expandedPaths: new Set([name]),
        lazyLoadedChildrenByPath: new Map(),
      })
    }
    expect(cache.size).toBe(4)

    // 访问 p1 刷新其 LRU 顺序，使 p2 成为最旧项
    expect(cache.get("/projects/p1")).toBeDefined()

    // 写入第 5 个项目，最旧的 p2 应被淘汰，p1 保留
    cache.save("/projects/p5", {
      expandedPaths: new Set(["p5"]),
      lazyLoadedChildrenByPath: new Map(),
    })

    expect(cache.size).toBe(4)
    expect(cache.has("/projects/p2")).toBe(false)
    expect(cache.has("/projects/p1")).toBe(true)
    expect(cache.has("/projects/p3")).toBe(true)
    expect(cache.has("/projects/p4")).toBe(true)
    expect(cache.has("/projects/p5")).toBe(true)
  })

  it("支持按目录或整项目失效懒加载子节点，同时保留展开态", () => {
    const cache = new FileTreeStateCache()
    cache.save("/projects/a", {
      expandedPaths: new Set(["a/b", "a/c"]),
      lazyLoadedChildrenByPath: new Map([
        ["a/b", [fileNode("a/b/1.ts")]],
        ["a/c", [fileNode("a/c/2.ts")]],
      ]),
    })

    cache.invalidateLazyChildren("/projects/a", ["a/b"])
    const afterPartial = cache.get("/projects/a")
    expect(afterPartial?.lazyLoadedChildrenByPath.has("a/b")).toBe(false)
    expect(afterPartial?.lazyLoadedChildrenByPath.has("a/c")).toBe(true)
    expect(afterPartial?.expandedPaths.has("a/b")).toBe(true)

    cache.invalidateLazyChildren("/projects/a")
    const afterFull = cache.get("/projects/a")
    expect(afterFull?.lazyLoadedChildrenByPath.size).toBe(0)
    expect(afterFull?.expandedPaths.size).toBe(2)
  })
})
