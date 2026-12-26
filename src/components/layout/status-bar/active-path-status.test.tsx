import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  ActivePathStatus,
  getRelativeOrCleanPath,
} from "@/components/layout/status-bar/active-path-status"
import { useDiffOverviewStatusStore } from "@/lib/files/diff-overview-status"
import { useAppUiStore } from "@/stores/app-ui-store"

const layoutMocks = vi.hoisted(() => ({
  activeWorkspaceTab: null as unknown,
  activePane: "files" as string,
  activeTabByPane: { files: null } as Record<string, unknown>,
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

vi.mock("@/hooks/workspace/use-workspace-layout", () => ({
  useWorkspaceLayoutProjection: (select?: (p: unknown) => unknown) => {
    const projection = { ...layoutMocks }
    return select ? select(projection) : projection
  },
}))

const fileStoreMocks = vi.hoisted(() => ({
  fileTabs: [] as Array<{ id: string; path?: string; title?: string }>,
}))

vi.mock("@/stores/workspace-file-store", () => ({
  useWorkspaceFileStore: (
    selector: (state: typeof fileStoreMocks) => unknown
  ) => selector(fileStoreMocks),
}))

const tabStoreMocks = vi.hoisted(() => ({
  tabs: [] as Array<Record<string, unknown>>,
}))

vi.mock("@/stores/tab-store", () => ({
  useTabStore: (selector: (state: typeof tabStoreMocks) => unknown) =>
    selector(tabStoreMocks),
}))

const appWorkspaceMocks = vi.hoisted(() => ({
  allFolders: [] as Array<{
    id: number
    path: string
    name: string
    project: FolderDetail["project"]
    git_branch?: string | null
  }>,
  activeFolderId: null as number | null,
  branches: new Map<number, string>(),
}))

vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: (
    selector: (state: typeof appWorkspaceMocks) => unknown
  ) => selector(appWorkspaceMocks),
}))

const terminalRuntimeMocks = vi.hoisted(() => ({
  sessions: {} as Record<string, { lastKnownCwd?: string }>,
}))

vi.mock("@/stores/terminal-runtime-store", () => ({
  useTerminalRuntimeStore: (
    selector: (state: typeof terminalRuntimeMocks) => unknown
  ) => selector(terminalRuntimeMocks),
}))

function project(name: string, main: number): FolderDetail["project"] {
  return { name, main_folder_id: main, pinned_at: null, sort_order: 0 }
}

describe("getRelativeOrCleanPath helper", () => {
  const folders = [
    {
      id: 1,
      path: "/home/user/project/my-app",
      name: "my-app",
      project: project("MyApp", 1),
    },
    {
      id: 2,
      path: "/home/user/project/my-app/sub",
      name: "sub",
      project: null,
    },
  ]

  it("extracts project alias and relative path for project file", () => {
    const result = getRelativeOrCleanPath(
      "/home/user/project/my-app/src/index.ts",
      folders
    )
    expect(result.projectName).toBe("MyApp")
    expect(result.relativePath).toBe("src/index.ts")
  })

  it("prioritizes longer matching project directory", () => {
    const result = getRelativeOrCleanPath(
      "/home/user/project/my-app/sub/package.json",
      folders
    )
    expect(result.projectName).toBe("sub")
    expect(result.relativePath).toBe("package.json")
  })

  it("cleans system absolute path with tilde fallback when not in projects", () => {
    const result = getRelativeOrCleanPath(
      "/home/user/.config/app/test.json",
      folders
    )
    expect(result.projectName).toBeNull()
    expect(result.relativePath).toBe("~/.config/app/test.json")
  })
})

describe("ActivePathStatus component", () => {
  beforeEach(() => {
    layoutMocks.activeWorkspaceTab = null
    layoutMocks.activePane = "files"
    layoutMocks.activeTabByPane = { files: null }
    fileStoreMocks.fileTabs = []
    tabStoreMocks.tabs = []
    appWorkspaceMocks.allFolders = [
      {
        id: 1,
        path: "/home/user/repo",
        name: "repo",
        project: project("MyRepo", 1),
        git_branch: "main",
      },
    ]
    appWorkspaceMocks.activeFolderId = 1
    appWorkspaceMocks.branches = new Map([[1, "main"]])
    terminalRuntimeMocks.sessions = {}
  })

  it("renders relative path and project name for focused file tab", () => {
    layoutMocks.activeWorkspaceTab = { kind: "file", id: "f-1" }
    fileStoreMocks.fileTabs = [
      { id: "f-1", path: "/home/user/repo/src/App.tsx", title: "App.tsx" },
    ]

    render(<ActivePathStatus />)

    expect(screen.getByText("MyRepo")).toBeTruthy()
    expect(screen.getByRole("button", { name: "src/App.tsx" })).toBeTruthy()
    expect(screen.getByTestId("active-location-status")).toHaveAttribute(
      "title",
      "/home/user/repo/src/App.tsx"
    )
  })

  it("shows the tab title instead of the virtual preview path", () => {
    layoutMocks.activeWorkspaceTab = { kind: "file", id: "f-1" }
    fileStoreMocks.fileTabs = [
      {
        id: "f-1",
        path: `/__berth_preview__/${encodeURIComponent("plugin-view:gh/readme?repo=acme%2Fdemo")}/readme.md`,
        title: "acme/demo",
      },
    ]

    render(<ActivePathStatus />)

    expect(screen.getByText("acme/demo")).toBeTruthy()
    expect(screen.queryByText(/__berth_preview__/)).toBeNull()
  })

  it("renders terminal relative working directory and title", () => {
    layoutMocks.activeWorkspaceTab = {
      kind: "primary",
      id: "term:1",
    }
    tabStoreMocks.tabs = [
      {
        id: "term:1",
        kind: "terminal",
        folderId: 1,
        terminalId: "t1",
        title: "Build Terminal",
        initialCwd: "/home/user/repo/packages/core",
      },
    ]

    render(<ActivePathStatus />)

    expect(screen.getByText("MyRepo")).toBeTruthy()
    expect(screen.getByText("packages/core · Build Terminal")).toBeTruthy()
  })

  it("keeps showing the main-area tab while the aux panel is focused", () => {
    layoutMocks.activePane = "conversation"
    layoutMocks.activeWorkspaceTab = { kind: "primary", id: "term:aux" }
    layoutMocks.activeTabByPane = { files: { kind: "file", id: "f-1" } }
    fileStoreMocks.fileTabs = [
      { id: "f-1", path: "/home/user/repo/src/App.tsx", title: "App.tsx" },
    ]
    tabStoreMocks.tabs = [
      {
        id: "term:aux",
        kind: "terminal",
        folderId: 1,
        terminalId: "t9",
        title: "claude",
      },
    ]

    render(<ActivePathStatus part="path" />)

    expect(screen.getByRole("button", { name: "src/App.tsx" })).toBeTruthy()
    expect(screen.queryByText(/claude/)).toBeNull()
  })

  it("renders conversation title and project name for conversation tab", () => {
    layoutMocks.activeWorkspaceTab = {
      kind: "primary",
      id: "conv:1",
    }
    tabStoreMocks.tabs = [
      {
        id: "conv:1",
        kind: "conversation",
        folderId: 1,
        title: "Refactor sidebar",
      },
    ]

    render(<ActivePathStatus />)

    expect(screen.getByText("MyRepo")).toBeTruthy()
    expect(screen.getByText("Refactor sidebar")).toBeTruthy()
  })

  it("renders global settings tab info when focused", () => {
    layoutMocks.activeWorkspaceTab = {
      kind: "global",
      id: "settings",
    }

    render(<ActivePathStatus />)

    expect(screen.getByText("location.settings")).toBeTruthy()
  })

  it("writes the whole path as folders and name, and locates it on click", async () => {
    const user = userEvent.setup()
    layoutMocks.activeWorkspaceTab = { kind: "file", id: "f-1" }
    const path = "/home/user/repo/src/components/tabs/item.tsx"
    fileStoreMocks.fileTabs = [{ id: "f-1", path, title: "item.tsx" }]
    appWorkspaceMocks.activeFolderId = 1

    render(<ActivePathStatus />)

    const button = screen.getByRole("button", {
      name: "src/components/tabs/item.tsx",
    })
    expect(button.textContent).toBe("src › components › tabs › item.tsx")
    expect(button).toHaveAttribute("title", path)

    await user.click(button)
    expect(useAppUiStore.getState().pendingRevealPath).toBe(
      "src/components/tabs/item.tsx"
    )
  })

  it("is plain text when the file can be located neither in the tree nor on this machine", () => {
    layoutMocks.activeWorkspaceTab = { kind: "file", id: "f-1" }
    fileStoreMocks.fileTabs = [
      { id: "f-1", path: "/home/user/notes/a.md", title: "a.md" },
    ]

    render(<ActivePathStatus />)

    expect(screen.getByRole("button", { name: "~/notes/a.md" })).toBeDisabled()
  })

  it("renders diff overview badge and line count stats in the bottom status bar", async () => {
    const user = userEvent.setup()
    const writeTextSpy = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextSpy },
      configurable: true,
      writable: true,
    })

    const diffTabId = "diff:commit:1:abcdef1234567890"
    layoutMocks.activeWorkspaceTab = { kind: "file", id: diffTabId }
    fileStoreMocks.fileTabs = [
      { id: diffTabId, kind: "diff", path: null, title: "Commit abcdef1" },
    ] as unknown as typeof fileStoreMocks.fileTabs
    useDiffOverviewStatusStore.getState().setStatus(diffTabId, {
      kind: "commit",
      badge: "abcdef1",
      copyText: "abcdef1234567890",
      description: null,
      fileCount: 3,
      additions: 42,
      deletions: 7,
      author: "Alice",
      date: "2026-11-20T10:00:00Z",
      pushed: false,
      allExpanded: false,
      fileFilter: "",
      onToggleAllFiles: vi.fn(),
      onFileFilterChange: vi.fn(),
    })

    const { unmount } = render(<ActivePathStatus />)

    const badgeBtn = screen.getByRole("button", { name: "abcdef1" })
    await user.click(badgeBtn)
    expect(writeTextSpy).toHaveBeenCalledWith("abcdef1234567890")

    const stats = screen.getByTestId("diff-status-info")
    expect(stats.textContent).toContain("+42")
    expect(stats.textContent).toContain("-7")
    expect(stats.textContent).toContain("Alice")

    unmount()
    useDiffOverviewStatusStore.getState().clearStatus(diffTabId)
  })
})
