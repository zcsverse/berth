import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { FileTree, FileTreeFile, FileTreeFolder } from "./file-tree"

function renderTree(keyboardNavigation: boolean) {
  return render(
    <FileTree
      keyboardNavigation={keyboardNavigation}
      expanded={new Set(["dir"])}
      selectedPath="dir"
    >
      <FileTreeFolder path="dir" name="dir">
        <FileTreeFile path="dir/file.ts" name="file.ts" />
      </FileTreeFolder>
    </FileTree>
  )
}

describe("FileTree rows", () => {
  it("indents one step per level and swaps the badge for actions", () => {
    const { container } = render(
      <FileTree expanded={new Set(["dir"])}>
        <FileTreeFolder path="dir" name="dir">
          <FileTreeFile
            path="dir/a.ts"
            name="a.ts"
            suffix="M"
            actions={<button type="button">more</button>}
          />
        </FileTreeFolder>
        <FileTreeFile path="b.ts" name="b.ts" />
      </FileTree>
    )
    const row = (path: string) =>
      container.querySelector<HTMLElement>(`[data-tree-row-path="${path}"]`)!
    // 文件与同级文件夹的图标对齐，子级再进一步。
    expect(row("dir").style.paddingLeft).toBe("0.5rem")
    expect(row("b.ts").style.paddingLeft).toBe("1.75rem")
    expect(row("dir/a.ts").style.paddingLeft).toBe("2.75rem")
    expect(screen.getByText("M").className).toContain("group-hover/row:hidden")
  })

  it("keeps the end of a long name visible", () => {
    const name = "a-very-long-component-name-for-the-tree.test.tsx"
    render(
      <FileTree>
        <FileTreeFile path={name} name={name} title={name} />
      </FileTree>
    )
    expect(screen.getByRole("treeitem", { name }).textContent).toBe(name)
    expect(screen.getByText(name.slice(-10)).className).toContain("shrink-0")
  })
})

describe("FileTree symlink affordance", () => {
  it("marks symlink folders and files with data-symlink icons", () => {
    const { container } = render(
      <FileTree expanded={new Set(["link-dir"])}>
        <FileTreeFolder
          path="link-dir"
          name="link-dir"
          symlink
          title="Symbolic link → /elsewhere"
        >
          <FileTreeFile
            path="link-dir/alias"
            name="alias"
            symlink
            title="Symbolic link → /elsewhere/file"
          />
        </FileTreeFolder>
      </FileTree>
    )

    const marks = container.querySelectorAll("[data-symlink]")
    expect(marks).toHaveLength(2)
    expect(screen.getByRole("button", { name: "link-dir" })).toHaveAttribute(
      "title",
      "Symbolic link → /elsewhere"
    )
    // Query by path marker — the parent treeitem's accessible name includes
    // nested file labels when expanded, so role+name is ambiguous.
    expect(
      container.querySelector('[data-tree-row-path="link-dir/alias"]')
    ).toHaveAttribute("title", "Symbolic link → /elsewhere/file")
  })
})

describe("FileTree keyboard focus topology", () => {
  it("collapses the opted-in tree to a single tab stop: only the container", () => {
    renderTree(true)

    const container = screen.getByRole("tree")
    const [folderItem, fileItem] = screen.getAllByRole("treeitem")
    const folderButton = screen.getByRole("button", { name: "dir" })

    // The container is the sole focus host...
    expect(container.tabIndex).toBe(0)
    // ...and every row — including the folder's native <button> header, which
    // would otherwise remain a default tab stop — is out of the tab order.
    expect(folderItem.tabIndex).toBe(-1)
    expect(folderButton.tabIndex).toBe(-1)
    expect(fileItem.tabIndex).toBe(-1)
  })

  it("points aria-activedescendant at the selected row's id", () => {
    renderTree(true)

    const container = screen.getByRole("tree")
    const [folderItem] = screen.getAllByRole("treeitem")

    expect(folderItem.id).toBeTruthy()
    expect(container).toHaveAttribute("aria-activedescendant", folderItem.id)
  })

  it("leaves per-row tab stops unchanged when keyboard navigation is off", () => {
    renderTree(false)

    const container = screen.getByRole("tree")
    const [folderItem, fileItem] = screen.getAllByRole("treeitem")
    const folderButton = screen.getByRole("button", { name: "dir" })

    // Unchanged legacy behavior: rows are individually focusable and the
    // container is not a virtual-focus host.
    expect(folderItem.tabIndex).toBe(0)
    expect(folderButton.tabIndex).toBe(0)
    expect(fileItem.tabIndex).toBe(0)
    expect(container).not.toHaveAttribute("aria-activedescendant")
  })
})
