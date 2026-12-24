import { useEffect, useMemo, useState } from "react"
import { gitLog } from "@/lib/api"
import { mainFolderId } from "@/lib/workspace/projects"
import type { FolderDetail } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

/** 一个 worktree 的最近提交；读不到（非 git、路径失效）时为 null。未提交改动走工作区实时流。 */
export interface WorktreeGit {
  commit: { message: string; date: string } | null
}

async function worktreeGit(path: string): Promise<WorktreeGit> {
  // 首页只展示最新一条提交标题与时间：跳过 --raw/--numstat/--shortstat 与 unpushed rev-list。
  const head = (
    await gitLog(
      path,
      1,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false
    )
  ).entries[0]
  return {
    commit: head
      ? { message: head.message.split("\n")[0], date: head.date }
      : null,
  }
}

/** 各成员（路径）的最近提交；读不到的只让那一行空着，重读时沿用上一轮的值。 */
export function useMemberGit(paths: string[]) {
  const [git, setGit] = useState<ReadonlyMap<string, WorktreeGit>>(new Map())
  const pathsKey = paths.join("\n")
  useEffect(() => {
    let disposed = false
    const list = pathsKey.split("\n").filter(Boolean)
    void Promise.all(
      list.map((path) => worktreeGit(path).catch(() => ({ commit: null })))
    ).then((rows) => {
      if (!disposed)
        setGit(new Map(list.map((path, index) => [path, rows[index]])))
    })
    return () => {
      disposed = true
    }
  }, [pathsKey])
  return git
}

/** 项目成员（不含 chat folder），主成员在前、其余按目录名。 */
export function useProjectMembers(
  folder: Pick<FolderDetail, "id" | "project">
) {
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const main = mainFolderId(folder)
  return useMemo(
    () =>
      allFolders
        .filter((f) => f.kind !== "chat" && mainFolderId(f) === main)
        .sort((a, b) =>
          a.id === main ? -1 : b.id === main ? 1 : a.name.localeCompare(b.name)
        ),
    [allFolders, main]
  )
}
