export type GitFileState =
  | "untracked"
  | "modified"
  | "staged"
  | "conflicted"
  | "deleted"
  | "renamed"

export interface GitFileDecoration {
  badge: "U" | "M" | "A" | "D" | "R" | "!"
  className: string
}

export function classifyGitFileState(status: string): GitFileState | null {
  const code = status.trim().toUpperCase()
  if (!code) return null
  if (code === "??") return "untracked"
  if (code.includes("U")) return "conflicted"
  if (code.includes("R") || code.includes("C")) return "renamed"
  if (code.includes("D")) return "deleted"
  if (code.includes("M") || code.includes("T")) return "modified"
  if (code.includes("A")) return "staged"
  return null
}

/** 目录的颜色由里面最要紧的变更决定：冲突 > 改动已有内容 > 全是新增。 */
const DIR_STATUS = ["??", "M", "UU"] as const

function dirRank(status: string): number {
  const state = classifyGitFileState(status)
  if (!state) return -1
  if (state === "conflicted") return 2
  return state === "untracked" || state === "staged" ? 0 : 1
}

/** 含有变更的各级上层目录 → 代表它的状态码（配合 {@link getGitFileDecoration} 取颜色）。 */
export function gitDirStatuses(
  files: Iterable<readonly [path: string, status: string]>
): Map<string, string> {
  const ranks = new Map<string, number>()
  for (const [path, status] of files) {
    const rank = dirRank(status)
    if (rank < 0) continue
    let dir = path.replace(/[\\/]+$/, "")
    for (;;) {
      const split = Math.max(dir.lastIndexOf("/"), dir.lastIndexOf("\\"))
      if (split <= 0) break
      dir = dir.slice(0, split)
      // 上层只会更要紧：这一级不用改，再往上也不用
      if ((ranks.get(dir) ?? -1) >= rank) break
      ranks.set(dir, rank)
    }
  }
  return new Map([...ranks].map(([dir, rank]) => [dir, DIR_STATUS[rank]]))
}

// 语义色往正文色靠一点：在选中行的底色上也要有 4.5 的对比度，又要和普通文件名分得开；红色本身偏亮，多靠一些。
const STATE_CLASS: Record<GitFileState, string> = {
  untracked: "text-[color-mix(in_oklab,var(--success)_90%,var(--foreground))]",
  staged: "text-[color-mix(in_oklab,var(--success)_90%,var(--foreground))]",
  modified: "text-[color-mix(in_oklab,var(--warning)_90%,var(--foreground))]",
  renamed: "text-[color-mix(in_oklab,var(--info)_90%,var(--foreground))]",
  deleted:
    "text-[color-mix(in_oklab,var(--destructive)_75%,var(--foreground))]",
  conflicted:
    "text-[color-mix(in_oklab,var(--destructive)_75%,var(--foreground))]",
}

export function getGitFileDecoration(
  status?: string
): GitFileDecoration | null {
  if (!status) return null
  const state = classifyGitFileState(status)
  if (!state) return null
  const className = STATE_CLASS[state]
  if (state === "untracked") return { badge: "U", className }
  if (state === "modified") return { badge: "M", className }
  if (state === "staged") return { badge: "A", className }
  if (state === "deleted") return { badge: "D", className }
  if (state === "renamed") return { badge: "R", className }
  if (state === "conflicted") return { badge: "!", className }
  return null
}
