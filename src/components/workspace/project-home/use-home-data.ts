import { useCallback, useEffect, useMemo, useState } from "react"
import { gitLog } from "@/lib/api"
import { mainFolderId } from "@/lib/workspace/projects"
import type { FolderDetail } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { listGroups } from "@/lib/agent/berth-group"
import {
  listBerthTasks,
  listBerthTaskViews,
  type BerthTaskSummary,
  type BerthTaskView,
} from "@/lib/agent/berth-tasks"

/** 一个 worktree 的最近提交；读不到（非 git、路径失效）时为 null。未提交改动走工作区实时流。 */
export interface WorktreeGit {
  commit: { message: string; date: string } | null
}

interface HomeData {
  tasks: BerthTaskSummary[]
  /** 派生视图：状态从 git / prd 推出（与任务侧栏同一口径），读不到时按 task.json 近似。 */
  views: Map<string, BerthTaskView>
  /** 主项目的 worktree 路径（与其他项目区分）。 */
  worktrees: string[]
  /** worktree 路径 → git 概况 */
  git: Map<string, WorktreeGit>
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

const EMPTY_BERTH = {
  tasks: [],
  views: new Map(),
  worktrees: [],
} satisfies Omit<HomeData, "git">

/**
 * 首页数据：任务与各 worktree 的 git 概况；单项失败只让那一块空着。
 * `worktreePaths` 是本空间项目成员（含主目录）的路径。
 *
 * 请求同时发出、按到达分三步写入：git 概况先到页面就出来，任务随后，
 * 任务视图（后端要跑一串 git，大项目近一秒）最后补上；重读时沿用上一轮的值，不闪空。
 */
export function useHomeData(folderId: number, worktreePaths: string[]) {
  const [data, setData] = useState<HomeData | null>(null)
  const [revision, setRevision] = useState(0)
  const pathsKey = worktreePaths.join("\n")
  useEffect(() => {
    let disposed = false
    const paths = pathsKey.split("\n").filter(Boolean)
    const rest = Promise.allSettled([
      listBerthTasks(folderId),
      listGroups(folderId, true),
    ])
    const views = Promise.allSettled([listBerthTaskViews(folderId)])
    void (async () => {
      const git = await Promise.allSettled(paths.map(worktreeGit))
      if (disposed) return
      const base = {
        git: new Map(
          paths.map((path, index) => {
            const result = git[index]
            return [
              path,
              result.status === "fulfilled"
                ? (result.value as WorktreeGit)
                : { commit: null },
            ]
          })
        ),
      }
      setData((prev) => ({
        ...(prev ?? EMPTY_BERTH),
        ...base,
      }))

      const [tasks, groups] = await rest
      if (disposed) return
      setData((prev) => ({
        ...prev!,
        tasks:
          tasks.status === "fulfilled" && tasks.value.ok
            ? tasks.value.result.tasks
            : [],
        worktrees:
          groups.status === "fulfilled" && groups.value.ok
            ? Object.values(groups.value.result.worktrees)
            : [],
      }))

      const [view] = await views
      if (disposed) return
      setData((prev) => ({
        ...prev!,
        views: new Map(
          view.status === "fulfilled" && view.value.ok
            ? view.value.result.tasks.map((item) => [item.taskDirName, item])
            : []
        ),
      }))
    })()
    return () => {
      disposed = true
    }
  }, [folderId, pathsKey, revision])
  return { data, reload: useCallback(() => setRevision((r) => r + 1), []) }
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
