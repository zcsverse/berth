import { describe, expect, it } from "vitest"
import {
  classifyGitFileState,
  getGitFileDecoration,
} from "@/components/layout/file-tree/git-file-state"

describe("git file decorations", () => {
  it.each([
    ["??", "untracked", "U", "success"],
    ["M", "modified", "M", "warning"],
    ["A", "staged", "A", "success"],
    ["D", "deleted", "D", "destructive"],
    ["R", "renamed", "R", "info"],
    ["UU", "conflicted", "!", "destructive"],
  ])("maps %s to a VS Code-style decoration", (status, state, badge, color) => {
    expect(classifyGitFileState(status)).toBe(state)
    expect(getGitFileDecoration(status)).toEqual(
      expect.objectContaining({ badge })
    )
    expect(getGitFileDecoration(status)?.className).toContain(color)
  })
})
