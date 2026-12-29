import { describe, expect, it } from "vitest"
import {
  classifyGitFileState,
  getGitFileDecoration,
  gitDirStatuses,
} from "@/components/layout/file-tree/git-file-state"

describe("git file decorations", () => {
  it.each([
    ["??", "untracked", "U", "git-added"],
    ["M", "modified", "M", "git-modified"],
    ["A", "staged", "A", "git-added"],
    ["D", "deleted", "D", "git-deleted"],
    ["R", "renamed", "R", "git-renamed"],
    ["UU", "conflicted", "!", "git-deleted"],
  ])("maps %s to a VS Code-style decoration", (status, state, badge, color) => {
    expect(classifyGitFileState(status)).toBe(state)
    expect(getGitFileDecoration(status)).toEqual(
      expect.objectContaining({ badge })
    )
    expect(getGitFileDecoration(status)?.className).toContain(color)
  })
})

describe("gitDirStatuses", () => {
  it("每一级上层目录取里面最要紧的变更，与文件先后无关", () => {
    const files: [string, string][] = [
      ["src/new/a.ts", "??"],
      ["src/new/b.ts", "A"],
      ["src/lib/c.ts", "D"],
      ["docs/d.md", "UU"],
      ["docs/e.md", "M"],
      ["root.md", "M"],
    ]
    const expected = { src: "M", "src/new": "??", "src/lib": "M", docs: "UU" }
    expect(Object.fromEntries(gitDirStatuses(files))).toEqual(expected)
    expect(Object.fromEntries(gitDirStatuses(files.reverse()))).toEqual(
      expected
    )
  })
})
