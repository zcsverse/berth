import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { GitFileTree } from "./git-file-tree"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
vi.mock("@/components/layout/sidebar/sidebar-header", () => ({
  SidebarHeaderActions: () => null,
  SidebarHeaderButton: () => null,
}))

afterEach(cleanup)

it("变更的文件名与所在目录都用状态色", () => {
  const change = (path: string, status: string) => ({
    path,
    status,
    additions: 0,
    deletions: 0,
  })
  render(
    <GitFileTree
      files={[
        change("new/a.ts", "??"),
        change("old/b.ts", "D"),
        change("c.ts", "M"),
      ]}
      onOpenDiff={() => {}}
      onOpenFilePreview={() => {}}
    />
  )
  const color = (name: string) =>
    screen
      .getByRole("treeitem", { name })
      .querySelector('[class*="color-mix"]')
      ?.className.match(/--(success|warning|destructive)/)?.[1]
  expect(color("c.ts")).toBe("warning")
  const dir = (name: string) => screen.getByRole("button", { name })
  expect(dir("new").innerHTML).toContain("--success")
  expect(dir("old").innerHTML).toContain("--warning")
})
