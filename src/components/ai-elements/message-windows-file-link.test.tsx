import { fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// End-to-end guard for the "Windows local file link renders as [blocked]" bug
// (issue #362). Exercises the REAL Streamdown pipeline (no streamdown mock) so
// the assertions cover actual rehype `sanitize` + `harden` behavior — the layer
// that read `E:` in `E:/…` as a URL protocol, stripped the href, and let harden
// replace the link with "<name> [blocked]". Only the leaf dependencies of the
// real link-safety hook are stubbed, so the click path (badge → link-safety →
// `openFilePreview`) is genuinely exercised too.
const mocks = vi.hoisted(() => ({
  openFilePreview: vi.fn(),
  openUrl: vi.fn(),
  toastError: vi.fn(),
  isDesktop: vi.fn(() => false),
  resolveWorkspaceReference: vi.fn(),
  focusProjectFileSearch: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  resolveWorkspaceReference: mocks.resolveWorkspaceReference,
}))

vi.mock("@/stores/app-ui-store", () => ({
  useAppUiStore: {
    getState: () => ({ focusProjectFileSearch: mocks.focusProjectFileSearch }),
  },
}))

vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: Object.assign(
    (select: (state: object) => unknown) => select({ allFolders: [] }),
    { getState: () => ({ allFolders: [] }) }
  ),
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("@/lib/notify", () => ({
  toast: { error: mocks.toastError },
}))

vi.mock("@/lib/platform", () => ({
  openUrl: mocks.openUrl,
}))

vi.mock("@/lib/transport", () => ({
  isDesktop: mocks.isDesktop,
}))

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { path: "/repo" } }),
}))

vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => ({
    openFilePreview: mocks.openFilePreview,
  }),
}))

import { MessageResponse } from "./message"

function fileBadgeButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    "button[data-resource-kind='file']"
  )
  if (!button) throw new Error("expected a clickable file badge")
  return button
}

describe("MessageResponse — Windows local file links (issue #362, real Streamdown)", () => {
  beforeEach(() => {
    mocks.openFilePreview.mockReset()
    mocks.openFilePreview.mockResolvedValue(undefined)
    mocks.openUrl.mockReset()
    mocks.openUrl.mockResolvedValue(undefined)
    mocks.toastError.mockReset()
    mocks.resolveWorkspaceReference.mockReset()
    // 写全的路径都算磁盘上有
    mocks.resolveWorkspaceReference.mockImplementation(
      async (root: string, text: string) =>
        root ? [] : [{ kind: "file", abs_path: text, rel_path: text }]
    )
    mocks.focusProjectFileSearch.mockReset()
    mocks.isDesktop.mockReset()
    mocks.isDesktop.mockReturnValue(false)
    vi.spyOn(window, "open").mockReturnValue(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("renders a bare Windows drive-path link as a file badge, not '[blocked]'", async () => {
    const { container } = render(
      <MessageResponse>{"[Gd.docx](E:/Desktop/docs/Gd.docx)"}</MessageResponse>
    )

    await waitFor(() => {
      expect(fileBadgeButton(container)).toBeTruthy()
    })
    expect(container.textContent).toContain("Gd.docx")
    expect(container.textContent).not.toContain("[blocked]")

    fireEvent.click(fileBadgeButton(container))
    await waitFor(() => {
      expect(mocks.openFilePreview).toHaveBeenCalledWith(
        "E:/Desktop/docs/Gd.docx",
        {
          line: undefined,
        }
      )
    })
    expect(window.open).not.toHaveBeenCalled()
  })

  it("renders a file:///E:/… link as a file badge, not '[blocked]'", async () => {
    const { container } = render(
      <MessageResponse>
        {"[Gd.docx](file:///E:/Desktop/docs/Gd.docx)"}
      </MessageResponse>
    )

    await waitFor(() => {
      expect(fileBadgeButton(container)).toBeTruthy()
    })
    expect(container.textContent).not.toContain("[blocked]")

    fireEvent.click(fileBadgeButton(container))
    await waitFor(() => {
      expect(mocks.openFilePreview).toHaveBeenCalledWith(
        "E:/Desktop/docs/Gd.docx",
        {
          line: undefined,
        }
      )
    })
  })

  it("handles a Chinese Windows path", async () => {
    const { container } = render(
      <MessageResponse>{"[手册](E:/桌面/使用手册/G手册.docx)"}</MessageResponse>
    )

    await waitFor(() => {
      expect(fileBadgeButton(container)).toBeTruthy()
    })
    expect(container.textContent).not.toContain("[blocked]")

    fireEvent.click(fileBadgeButton(container))
    await waitFor(() => {
      expect(mocks.openFilePreview).toHaveBeenCalledWith(
        "E:/桌面/使用手册/G手册.docx",
        { line: undefined }
      )
    })
  })

  it("handles a URL-encoded Windows path with spaces", async () => {
    const { container } = render(
      <MessageResponse>
        {"[手册](E:/My%20Docs/%E6%89%8B%E5%86%8C.docx)"}
      </MessageResponse>
    )

    await waitFor(() => {
      expect(fileBadgeButton(container)).toBeTruthy()
    })
    expect(container.textContent).not.toContain("[blocked]")

    fireEvent.click(fileBadgeButton(container))
    await waitFor(() => {
      expect(mocks.openFilePreview).toHaveBeenCalledWith(
        "E:/My Docs/手册.docx",
        {
          line: undefined,
        }
      )
    })
  })

  it("keeps blocking javascript:/data:/vbscript: links", async () => {
    for (const href of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
    ]) {
      const { container, unmount } = render(
        <MessageResponse>{`[click](${href})`}</MessageResponse>
      )
      await waitFor(() => {
        expect(container.textContent).toContain("[blocked]")
      })
      // No openable file/web affordance was minted for a dangerous scheme.
      expect(container.querySelector("button[data-resource-kind]")).toBeNull()
      unmount()
    }
  })

  it("does not regress POSIX file links", async () => {
    const { container } = render(
      <MessageResponse>{"[app](file:///repo/src/app.ts)"}</MessageResponse>
    )

    await waitFor(() => {
      expect(fileBadgeButton(container)).toBeTruthy()
    })
    expect(container.textContent).not.toContain("[blocked]")

    fireEvent.click(fileBadgeButton(container))
    await waitFor(() => {
      expect(mocks.openFilePreview).toHaveBeenCalledWith("/repo/src/app.ts", {
        line: undefined,
      })
    })
  })

  it("documents the known UNC end-to-end limitation (out of scope for #362)", async () => {
    // remark rewrites file://server/share/doc.md to the backslash UNC form
    // `\\server\share\doc.md` (the correct LOCAL signal for link-safety). But
    // rehype-harden re-parses hrefs with `new URL` and only retries relatives
    // starting with `/` `./` `../`, so a backslash href fails to parse and is
    // blocked — while a forward-slash `//server/share` would be collapsed to a
    // hostless `/share/…` (losing the server). UNC therefore can't be expressed
    // as a harden-surviving relative URL without inventing a scheme, which #362
    // forbids. This test pins the CURRENT behavior so a future UNC fix updates
    // it deliberately. The remark layer + the click routing of the backslash
    // form stay covered by their own unit tests (no regression there).
    const { container } = render(
      <MessageResponse>{"[doc](file://server/share/doc.md)"}</MessageResponse>
    )

    await waitFor(() => {
      expect(container.textContent).toContain("[blocked]")
    })
    expect(container.querySelector("button[data-resource-kind]")).toBeNull()
    expect(mocks.openFilePreview).not.toHaveBeenCalled()
  })

  it("does not regress https links (routed to the browser, not the file opener)", async () => {
    const { container } = render(
      <MessageResponse>{"[docs](https://example.com)"}</MessageResponse>
    )

    await waitFor(() => {
      expect(container.querySelector("[data-streamdown='link']")).not.toBeNull()
    })
    expect(container.textContent).not.toContain("[blocked]")

    fireEvent.click(container.querySelector("[data-streamdown='link']")!)
    await waitFor(() => {
      // Streamdown normalizes the href through `new URL`, adding the trailing
      // slash; the click still routes to the browser (never the file opener).
      expect(window.open).toHaveBeenCalledWith(
        "https://example.com/",
        "_blank",
        "noreferrer"
      )
    })
    expect(mocks.openFilePreview).not.toHaveBeenCalled()
  })

  it("turns an inline-code file path into a clickable file badge that jumps to the line", async () => {
    const { container } = render(
      <MessageResponse>
        {"改在 `src/app/page.tsx:42`，调用 `group.refresh()` 不变。"}
      </MessageResponse>
    )

    await waitFor(() => {
      expect(fileBadgeButton(container)).toBeTruthy()
    })
    // 标签只显示文件名，完整路径在 title 里。
    expect(fileBadgeButton(container).textContent).toContain("page.tsx:42")
    expect(fileBadgeButton(container).title).toContain("src/app/page.tsx")
    expect(container.textContent).not.toContain("[blocked]")
    // 非路径的行内代码保持原样。
    expect(
      container.querySelector("[data-streamdown='inline-code']")?.textContent
    ).toBe("group.refresh()")

    fireEvent.click(fileBadgeButton(container))
    await waitFor(() => {
      expect(mocks.openFilePreview).toHaveBeenCalledWith(
        "/repo/src/app/page.tsx",
        {
          line: 42,
        }
      )
    })
  })

  it("opens the single project match for a bare file name", async () => {
    mocks.resolveWorkspaceReference.mockImplementation(async (root: string) =>
      root
        ? [
            {
              kind: "file",
              abs_path: "/repo/src/tasks/ops.rs",
              rel_path: "src/tasks/ops.rs",
            },
          ]
        : []
    )
    const { container } = render(
      <MessageResponse>{"见 `ops.rs:334`"}</MessageResponse>
    )
    await waitFor(() => expect(fileBadgeButton(container)).toBeTruthy())

    fireEvent.click(fileBadgeButton(container))
    await waitFor(() => {
      expect(mocks.openFilePreview).toHaveBeenCalledWith(
        "/repo/src/tasks/ops.rs",
        { line: 334 }
      )
    })
    expect(mocks.resolveWorkspaceReference).toHaveBeenCalledWith(
      "/repo",
      "ops.rs"
    )
  })

  it("hands an ambiguous file name to the project file search", async () => {
    mocks.resolveWorkspaceReference.mockResolvedValue([
      { kind: "file", abs_path: "/repo/a/mod.rs", rel_path: "a/mod.rs" },
      { kind: "file", abs_path: "/repo/b/mod.rs", rel_path: "b/mod.rs" },
    ])
    const { container } = render(
      <MessageResponse>{"见 `mod.rs`"}</MessageResponse>
    )
    await waitFor(() => expect(fileBadgeButton(container)).toBeTruthy())

    fireEvent.click(fileBadgeButton(container))
    await waitFor(() => {
      expect(mocks.focusProjectFileSearch).toHaveBeenCalledWith("mod.rs")
    })
    expect(mocks.openFilePreview).not.toHaveBeenCalled()
  })
})
