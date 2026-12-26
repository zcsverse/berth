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

// 语义色往正文色靠四分之一：标记只有一个小字母，在选中行的底色上也要有 4.5 的对比度。
const STATE_CLASS: Record<GitFileState, string> = {
  untracked: "text-[color-mix(in_oklab,var(--success)_75%,var(--foreground))]",
  staged: "text-[color-mix(in_oklab,var(--success)_75%,var(--foreground))]",
  modified: "text-[color-mix(in_oklab,var(--warning)_75%,var(--foreground))]",
  renamed: "text-[color-mix(in_oklab,var(--info)_75%,var(--foreground))]",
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
