import { beforeEach, describe, expect, it, vi } from "vitest"
import * as api from "@/lib/api"
import * as localImage from "@/lib/files/local-image"
import { isResourceFileTab } from "@/lib/files/file-workspace-tab"
import { fileTabIsInFolderScope } from "@/lib/workspace/tab-scope"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useAppUiStore } from "@/stores/app-ui-store"
import {
  resetWorkspaceFileStore,
  useWorkspaceFileStore,
} from "@/stores/workspace-file-store"
import {
  resetWorkspaceLayoutStore,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store"
import {
  createWorkspaceRuntime,
  type WorkspaceRuntimeDependencies,
} from "@/lib/workspace/workspace-runtime"

const folders = [{ id: 1, path: "/repo" }]
const deps: WorkspaceRuntimeDependencies = {
  scope: 1,
  folders,
  translate: (key, values) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
  confirm: () => true,
}

beforeEach(() => {
  resetWorkspaceFileStore()
  resetWorkspaceLayoutStore()
  useAppWorkspaceStore.setState({ allFolders: [], activeFolderId: null })
  vi.restoreAllMocks()
})

describe("workspace runtime", () => {
  it.each([
    { path: "/loose/file.rs", owner: null },
    { path: "/repo/file.rs", owner: 1 },
  ])(
    "opens $path for a reveal request in the current project",
    async ({ path, owner }) => {
      const allFolders = [...folders, { id: 2, path: "/other" }]
      useAppWorkspaceStore.setState({
        allFolders: allFolders as never,
        activeFolderId: 1,
      })
      vi.spyOn(api, "readFileForEdit").mockResolvedValue({
        path: "file.rs",
        content: "first\nsecond",
        etag: "synthetic-cross-project",
        mtime_ms: 1,
        readonly: false,
        line_ending: "lf",
      })
      const onReveal = vi.fn()
      await createWorkspaceRuntime().openFilePreview(
        path,
        { line: 2, onReveal },
        { ...deps, folders: allFolders }
      )
      const state = useWorkspaceFileStore.getState()
      const tab = state.fileTabs.find((candidate) => candidate.path === path)
      expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
      expect(state.activeFileTabId).toBe(tab?.id)
      expect(tab?.folderId).toBe(owner)
      expect(tab?.lifetime).toBeUndefined()
      expect(tab?.openedInFolderId).toBe(1)
      expect(state.unseenFileTabIds.size).toBe(0)
      expect(state.pendingFileReveal).toMatchObject({ path, ready: true })
      expect(onReveal).not.toHaveBeenCalled()
    }
  )

  it("opens another project's file in the background for a reveal request", async () => {
    const path = "/other/file.rs"
    const allFolders = [...folders, { id: 2, path: "/other" }]
    useAppWorkspaceStore.setState({
      allFolders: allFolders as never,
      activeFolderId: 1,
    })
    vi.spyOn(api, "readFileForEdit").mockResolvedValue({
      path: "file.rs",
      content: "first\nsecond",
      etag: "synthetic-cross-project",
      mtime_ms: 1,
      readonly: false,
      line_ending: "lf",
    })
    const onReveal = vi.fn()
    await createWorkspaceRuntime().openFilePreview(
      path,
      { line: 2, onReveal, background: true },
      { ...deps, folders: allFolders }
    )
    const state = useWorkspaceFileStore.getState()
    const tab = state.fileTabs.find((candidate) => candidate.path === path)
    // `berth open` 不切项目：留在当前项目，tab 标绿点，立即回执。
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
    expect(tab?.folderId).toBe(2)
    expect(state.unseenFileTabIds.has(tab!.id)).toBe(true)
    expect(onReveal).toHaveBeenCalledWith({ state: "opened", path, line: 2 })
    // 行定位留到切过去时：pending 仍在，但不再回执。
    expect(state.pendingFileReveal).toMatchObject({
      path,
      line: 2,
      ready: true,
    })
    expect(state.pendingFileReveal?.onComplete).toBeUndefined()
  })

  it.each(["/other/note.md", "/other/a.png"])(
    "shows %s right where the user opened it, and only there",
    async (path) => {
      const allFolders = [...folders, { id: 2, path: "/other" }]
      useAppWorkspaceStore.setState({
        allFolders: allFolders as never,
        activeFolderId: 1,
      })
      vi.spyOn(api, "readFileForEdit").mockResolvedValue({
        path: "note.md",
        content: "x",
        etag: "e",
        mtime_ms: 1,
        readonly: false,
        line_ending: "lf",
      })
      vi.spyOn(localImage, "readLocalImageBlob").mockResolvedValue(new Blob())
      await createWorkspaceRuntime().openFilePreview(path, undefined, {
        ...deps,
        folders: allFolders,
      })
      const state = useWorkspaceFileStore.getState()
      const tab = state.fileTabs[0]
      expect(state.activeFileTabId).toBe(tab.id)
      expect(state.unseenFileTabIds.size).toBe(0)
      expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
      // 归属不变（Git 对比、监听按它），只是显示在这里
      expect(tab.folderId).toBe(2)
      expect(fileTabIsInFolderScope(tab, 1, allFolders)).toBe(true)
      expect(fileTabIsInFolderScope(tab, 2, allFolders)).toBe(false)
    }
  )

  it("shows an already open tab in both projects when the user opens it from another", async () => {
    const allFolders = [...folders, { id: 2, path: "/other" }]
    vi.spyOn(api, "readFileForEdit").mockResolvedValue({
      path: "file.rs",
      content: "x",
      etag: "e",
      mtime_ms: 1,
      readonly: false,
      line_ending: "lf",
    })
    const runtime = createWorkspaceRuntime()
    await runtime.openFilePreview("/other/file.rs", undefined, {
      ...deps,
      scope: 2,
      folders: allFolders,
    })
    await runtime.openFilePreview("/other/file.rs", undefined, {
      ...deps,
      folders: allFolders,
    })
    const state = useWorkspaceFileStore.getState()
    const tab = state.fileTabs.find((t) => t.path === "/other/file.rs")
    expect(state.fileTabs).toHaveLength(1)
    expect(tab?.lifetime).toBeUndefined()
    // 同一张标签，项目 2 里的不搬走
    expect(tab?.openedInFolderId).toBe(2)
    expect(fileTabIsInFolderScope(tab!, 2, allFolders)).toBe(true)
    expect(fileTabIsInFolderScope(tab!, 1, allFolders)).toBe(true)
    expect(state.unseenFileTabIds.has(tab!.id)).toBe(false)
  })

  it("registers a target-bound receipt even when no line is requested", async () => {
    vi.spyOn(api, "readFileBase64").mockResolvedValue("aW1hZ2U=")
    const onReveal = vi.fn()
    await createWorkspaceRuntime().openFilePreview(
      "/repo/./image.png",
      { onReveal },
      deps
    )
    expect(useWorkspaceFileStore.getState().pendingFileReveal).toMatchObject({
      path: "/repo/image.png",
      line: null,
      onComplete: onReveal,
    })
    expect(onReveal).not.toHaveBeenCalled()
  })

  it("marks only its still-current reveal ready after loading completes", async () => {
    let finishLoad!: (data: string) => void
    vi.spyOn(api, "readFileBase64").mockImplementation(
      () =>
        new Promise((resolve) => {
          finishLoad = resolve
        })
    )
    const onReveal = vi.fn()
    const opening = createWorkspaceRuntime().openFilePreview(
      "/repo/image.png",
      { onReveal },
      deps
    )
    await vi.waitFor(() =>
      expect(useWorkspaceFileStore.getState().pendingFileReveal?.ready).toBe(
        false
      )
    )
    finishLoad("aW1hZ2U=")
    await opening
    expect(useWorkspaceFileStore.getState().pendingFileReveal?.ready).toBe(true)
    expect(onReveal).not.toHaveBeenCalled()
  })

  it("never restores a replaced reveal when its old load completes", async () => {
    let finishLoad!: (data: string) => void
    vi.spyOn(api, "readFileBase64").mockImplementation(
      () =>
        new Promise((resolve) => {
          finishLoad = resolve
        })
    )
    const onReveal = vi.fn()
    const opening = createWorkspaceRuntime().openFilePreview(
      "/repo/image.png",
      { onReveal },
      deps
    )
    await vi.waitFor(() =>
      expect(useWorkspaceFileStore.getState().pendingFileReveal).not.toBeNull()
    )
    const replacement = {
      requestId: 999,
      path: "/synthetic/other.rs",
      line: 1,
      page: null,
      ready: false,
    }
    useWorkspaceFileStore.getState().setPendingFileReveal(replacement)
    finishLoad("aW1hZ2U=")
    await opening
    expect(useWorkspaceFileStore.getState().pendingFileReveal).toBe(replacement)
    expect(onReveal).toHaveBeenCalledWith({
      state: "failed",
      message: expect.stringContaining("cancel"),
    })
  })

  it("does not register a late reveal after its waiter has been aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const onReveal = vi.fn()
    const read = vi.spyOn(api, "readFileBase64")
    await expect(
      createWorkspaceRuntime().openFilePreview(
        "/repo/image.png",
        { onReveal, signal: controller.signal },
        deps
      )
    ).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
    expect(useWorkspaceFileStore.getState().pendingFileReveal).toBeNull()
  })

  it("uses the source editor for line requests instead of HTML preview", async () => {
    vi.spyOn(api, "readFileForEdit").mockResolvedValue({
      path: "page.html",
      content: "first\nsecond",
      etag: "synthetic",
      mtime_ms: 1,
      readonly: false,
      line_ending: "lf",
    })
    const runtime = createWorkspaceRuntime()
    await runtime.openFilePreview("/repo/page.html", undefined, deps)
    const tabId = useWorkspaceFileStore.getState().fileTabs[0].id
    expect(useWorkspaceFileStore.getState().previewFileTabIds.has(tabId)).toBe(
      true
    )
    await runtime.openFilePreview(
      "/repo/page.html",
      { line: 2, onReveal: vi.fn() },
      deps
    )
    expect(useWorkspaceFileStore.getState().previewFileTabIds.has(tabId)).toBe(
      false
    )
  })

  it("closing the active file selects its neighbor in the same tab group", async () => {
    useAppWorkspaceStore.setState({
      allFolders: folders as never,
      activeFolderId: 1,
    })
    vi.spyOn(api, "readFileForEdit").mockResolvedValue({
      path: "x",
      content: "x",
      etag: "synthetic",
      mtime_ms: 1,
      readonly: false,
      line_ending: "lf",
    })
    const runtime = createWorkspaceRuntime()
    for (const name of ["a", "b", "c"]) {
      await runtime.openFilePreview(`/repo/${name}.ts`, undefined, deps)
    }
    const [a, b, c] = useWorkspaceFileStore.getState().fileTabs
    useWorkspaceLayoutStore.setState({
      placementByScope: { "project:1": { [`file:${c.id}`]: "files-split" } },
    })
    useWorkspaceLayoutStore
      .getState()
      .selectWorkspaceTab({ kind: "file", id: b.id, type: "file" })
    expect(useWorkspaceFileStore.getState().activeFileTabId).toBe(b.id)

    await runtime.closeFileTab(b.id, deps)

    // The global next tab would be `c`, but it lives in the right group.
    expect(useWorkspaceFileStore.getState().activeFileTabId).toBe(a.id)
    expect(useWorkspaceLayoutStore.getState().activeTabByPane.files?.id).toBe(
      a.id
    )
  })

  it.each([
    ["关闭其他", "a", ["a", "web", "pinned"], "a"],
    ["关闭所有", null, ["web", "pinned"], "web"],
  ] as const)("%s不关全局标签", async (_name, keep, left, active) => {
    useAppWorkspaceStore.setState({
      allFolders: folders as never,
      activeFolderId: 1,
    })
    const tab = (id: string, kind: string, lifetime: string) =>
      ({ id, kind, lifetime, title: id, folderId: 1, path: null }) as never
    useWorkspaceFileStore
      .getState()
      .setFileTabs([
        tab("a", "diff", "project"),
        tab("web", "browser", "global"),
        tab("b", "diff", "project"),
        tab("pinned", "diff", "global"),
      ])
    useWorkspaceFileStore.getState().setActiveFileTabId("b")
    const runtime = createWorkspaceRuntime()
    if (keep) await runtime.closeOtherFileTabs(keep, deps)
    else await runtime.closeAllFileTabs(deps)
    const state = useWorkspaceFileStore.getState()
    expect(state.fileTabs.map((item) => item.id)).toEqual(left)
    expect(state.activeFileTabId).toBe(active)
  })

  it("cancels a pending receipt when its file tab is closed", async () => {
    vi.spyOn(api, "readFileBase64").mockResolvedValue("aW1hZ2U=")
    const runtime = createWorkspaceRuntime()
    const onReveal = vi.fn()
    await runtime.openFilePreview("/repo/image.png", { onReveal }, deps)
    const tab = useWorkspaceFileStore.getState().fileTabs[0]
    await runtime.closeFileTab(tab.id, deps)
    expect(useWorkspaceFileStore.getState().pendingFileReveal).toBeNull()
    expect(onReveal).toHaveBeenCalledWith({
      state: "failed",
      message: expect.stringContaining("cancel"),
    })
  })

  it("rejects a requested receipt when resource loading fails instead of accepting a cleared tab", async () => {
    vi.spyOn(api, "readFileBase64").mockRejectedValue(
      new Error("synthetic load failure")
    )
    const onReveal = vi.fn()
    await expect(
      createWorkspaceRuntime().openFilePreview(
        "/repo/image.png",
        { onReveal },
        deps
      )
    ).rejects.toThrow("file could not be loaded")
    expect(onReveal).not.toHaveBeenCalledWith(
      expect.objectContaining({ state: "opened" })
    )
    expect(useWorkspaceFileStore.getState().fileTabs).toHaveLength(0)
  })

  it("opens resource previews without a React owner", async () => {
    useAppWorkspaceStore.setState({
      allFolders: folders as never,
      activeFolderId: 1,
    })
    vi.spyOn(api, "readFileBase64").mockResolvedValue("aW1hZ2U=")
    const runtime = createWorkspaceRuntime()

    await runtime.openFilePreview("/repo/image.png", undefined, deps)

    const tab = useWorkspaceFileStore.getState().fileTabs[0]
    const preview = tab && isResourceFileTab(tab) ? tab.preview : null
    expect(preview).toMatchObject({ kind: "image", revision: 1 })
    const blob = preview?.kind === "image" ? preview.blob : null
    expect(blob?.type).toBe("image/png")
    expect(blob?.size).toBe(5)
    expect(useWorkspaceLayoutStore.getState().activeWorkspaceTab?.id).toBe(
      tab?.id
    )
  })

  it("reloads a restored image in the other split pane without taking focus", async () => {
    useAppWorkspaceStore.setState({
      allFolders: folders as never,
      activeFolderId: 1,
    })
    vi.spyOn(api, "readFileBase64").mockResolvedValue("aW1hZ2U=")
    const runtime = createWorkspaceRuntime()
    await runtime.openFilePreview("/repo/a.png", undefined, deps)
    await runtime.openFilePreview("/repo/b.png", undefined, deps)
    // 刷新后恢复出来的样子：没有图片内容、待补读
    useWorkspaceFileStore.getState().setFileTabs((tabs) =>
      tabs.map((tab) =>
        tab.path === "/repo/a.png" && isResourceFileTab(tab)
          ? {
              ...tab,
              stale: true,
              preview: { kind: "image", revision: 0, blob: null },
            }
          : tab
      )
    )
    const focused = useWorkspaceLayoutStore.getState().activeWorkspaceTab?.id

    await runtime.reloadOpenFileBackground("/repo/a.png", deps)

    const tab = useWorkspaceFileStore
      .getState()
      .fileTabs.find((candidate) => candidate.path === "/repo/a.png")
    const preview = tab && isResourceFileTab(tab) ? tab.preview : null
    expect(preview?.kind === "image" ? preview.blob?.size : null).toBe(5)
    expect(tab?.stale).toBe(false)
    expect(useWorkspaceLayoutStore.getState().activeWorkspaceTab?.id).toBe(
      focused
    )
  })

  it("loads a working-tree diff into a stable file tab", async () => {
    useAppWorkspaceStore.setState({
      allFolders: folders as never,
      activeFolderId: 1,
    })
    vi.spyOn(api, "gitDiff").mockResolvedValue("diff --git a/a.ts b/a.ts")
    // HEAD 里没有这个文件：后端回空串
    vi.spyOn(api, "gitShowFile").mockResolvedValue("")
    const runtime = createWorkspaceRuntime()

    await runtime.openWorkingTreeDiff("src/a.ts", undefined, deps)

    const tab = useWorkspaceFileStore.getState().fileTabs[0]
    expect(tab?.kind).toBe("rich-diff")
    expect(tab && "originalContent" in tab ? tab.originalContent : null).toBe(
      ""
    )
  })

  it("shows a git read failure instead of an empty diff", async () => {
    useAppWorkspaceStore.setState({
      allFolders: folders as never,
      activeFolderId: 1,
    })
    vi.spyOn(api, "gitShowFile").mockRejectedValue(new Error("bad object"))
    const runtime = createWorkspaceRuntime()

    await runtime.openWorkingTreeDiff("src/a.ts", undefined, deps)

    const tab = useWorkspaceFileStore.getState().fileTabs[0]
    expect(tab?.saveState).toBe("error")
    expect(tab?.saveError).toContain("bad object")
  })

  it("keeps conflict queue ownership in the file store", () => {
    const runtime = createWorkspaceRuntime()
    runtime.enqueueExternalConflict({
      path: "/repo/a.ts",
      diskContent: "disk",
      unsavedContent: "local",
      signature: "etag-2",
    })

    expect(runtime.externalConflict?.path).toBe("/repo/a.ts")
    runtime.dismissExternalConflict()
    expect(useWorkspaceFileStore.getState().externalConflictQueue).toEqual([])
  })

  it("closes dirty tabs through the injected confirmation boundary", async () => {
    useAppWorkspaceStore.setState({
      allFolders: folders as never,
      activeFolderId: 1,
    })
    vi.spyOn(api, "readFileForEdit").mockResolvedValue({
      path: "a.ts",
      content: "disk",
      etag: "etag-1",
      mtime_ms: 1,
      readonly: false,
      line_ending: "lf",
    })
    const runtime = createWorkspaceRuntime()
    await runtime.openFilePreview("/repo/a.ts", undefined, deps)
    runtime.updateFileTabContent(
      useWorkspaceFileStore.getState().activeFileTabId ?? "",
      "local"
    )
    const confirm = vi.fn(async () => false)

    await runtime.closeFileTab("file:%2Frepo%2Fa.ts", { ...deps, confirm })

    expect(confirm).toHaveBeenCalledOnce()
    expect(useWorkspaceFileStore.getState().fileTabs).toHaveLength(1)
  })

  it("toasts error and closes tab when resource loading fails", async () => {
    useAppWorkspaceStore.setState({
      allFolders: folders as never,
      activeFolderId: 1,
    })
    vi.spyOn(api, "readFileBase64").mockRejectedValue(
      new Error("File does not exist")
    )
    const runtime = createWorkspaceRuntime()

    await runtime.openFilePreview("/repo/nonexistent.png", undefined, deps)

    expect(useWorkspaceFileStore.getState().fileTabs).toHaveLength(0)
  })

  it("closes clean tabs across scopes and marks dirty tabs missingOnDisk on deletion", async () => {
    const multiFolders = [
      { id: 1, path: "/repo" },
      { id: 2, path: "/other" },
    ]
    useAppWorkspaceStore.setState({
      allFolders: multiFolders as never,
      activeFolderId: 1,
    })
    useWorkspaceFileStore.getState().restoreFileTabs({
      tabs: [
        {
          id: "file:%2Frepo%2Fdocs%2Fclean.md",
          kind: "file",
          dataMode: "text",
          previewKind: "markdown",
          folderId: 1,
          openedInFolderId: 1,
          title: "clean.md",
          description: "/repo/docs/clean.md",
          path: "/repo/docs/clean.md",
          language: "markdown",
          content: "a",
          savedContent: "a",
          isDirty: false,
          etag: "e1",
          mtimeMs: 1,
          readonly: false,
          lineEnding: "lf",
          loading: false,
          saveState: "idle",
          saveError: null,
        },
        {
          id: "file:%2Frepo%2Fdocs%2Fdirty.md",
          kind: "file",
          dataMode: "text",
          previewKind: "markdown",
          folderId: 1,
          openedInFolderId: 1,
          title: "dirty.md",
          description: "/repo/docs/dirty.md",
          path: "/repo/docs/dirty.md",
          language: "markdown",
          content: "edited",
          savedContent: "orig",
          isDirty: true,
          etag: "e2",
          mtimeMs: 1,
          readonly: false,
          lineEnding: "lf",
          loading: false,
          saveState: "idle",
          saveError: null,
        },
        {
          id: "file:%2Frepo%2Fdocs-v2%2Fsafe.md",
          kind: "file",
          dataMode: "text",
          previewKind: "markdown",
          folderId: 1,
          openedInFolderId: 1,
          title: "safe.md",
          description: "/repo/docs-v2/safe.md",
          path: "/repo/docs-v2/safe.md",
          language: "markdown",
          content: "keep",
          savedContent: "keep",
          isDirty: false,
          etag: "e3",
          mtimeMs: 1,
          readonly: false,
          lineEnding: "lf",
          loading: false,
          saveState: "idle",
          saveError: null,
        },
        {
          id: "file:%2Fother%2Fpaper.pdf",
          kind: "file",
          dataMode: "resource",
          folderId: 2,
          openedInFolderId: 2,
          title: "paper.pdf",
          description: "/other/paper.pdf",
          path: "/other/paper.pdf",
          preview: { kind: "pdf", revision: 0 },
          readonly: true,
          loading: false,
          saveState: "idle",
          saveError: null,
        },
      ],
      activeTabId: "file:%2Frepo%2Fdocs%2Fclean.md",
      activeTabIdByScope: { "2": "file:%2Fother%2Fpaper.pdf" },
    })

    const runtime = createWorkspaceRuntime()
    runtime.handleFilesMissing(["/repo/docs", "/other/paper.pdf"], {
      ...deps,
      folders: multiFolders,
    })

    const remaining = useWorkspaceFileStore.getState().fileTabs
    // 干净的当前项目与跨项目 PDF Tab 均关闭；相似前缀目录 docs-v2 不受影响；脏 Tab 保留并标已删除。
    expect(remaining.map((t) => t.id)).toEqual([
      "file:%2Frepo%2Fdocs%2Fdirty.md",
      "file:%2Frepo%2Fdocs-v2%2Fsafe.md",
    ])
    expect(remaining[0].missingOnDisk).toBe(true)
    expect(remaining[0].stale).toBe(true)
    expect(
      useWorkspaceFileStore.getState().activeTabIdByScope["2"]
    ).toBeUndefined()
  })
})

describe("opening a main-area tab on a phone", () => {
  const openReadme = async () => {
    useAppWorkspaceStore.setState({
      allFolders: folders as never,
      activeFolderId: 1,
    })
    vi.spyOn(api, "readFileForEdit").mockResolvedValue({
      path: "README.md",
      content: "hi",
      etag: "synthetic-mobile",
      mtime_ms: 1,
      readonly: false,
      line_ending: "lf",
    })
    await createWorkspaceRuntime().openFilePreview("/repo/README.md", {}, deps)
  }
  const phone = (matches: boolean) => {
    useAppUiStore.setState({ mobileLayout: matches })
  }

  it("folds away the aux panel and sidebar covering the main area", async () => {
    phone(true)
    useAppUiStore.setState({ auxPanelOpen: true, sidebarOpen: true })
    await openReadme()
    expect(useAppUiStore.getState()).toMatchObject({
      auxPanelOpen: false,
      sidebarOpen: false,
    })
    phone(false)
  })

  it("keeps the aux panel when startup restores a file tab", async () => {
    await openReadme()
    const id = useWorkspaceFileStore.getState().activeFileTabId!
    phone(true)
    useAppUiStore.setState({ auxPanelOpen: true })
    // 启动恢复直接走布局 store，不经运行时。
    useWorkspaceLayoutStore.getState().activateFileTab(id)
    expect(useAppUiStore.getState().auxPanelOpen).toBe(true)
    phone(false)
  })

  it("leaves desktop panels alone: they sit beside the main area", async () => {
    phone(false)
    useAppUiStore.setState({ auxPanelOpen: true, sidebarOpen: true })
    await openReadme()
    expect(useAppUiStore.getState()).toMatchObject({
      auxPanelOpen: true,
      sidebarOpen: true,
    })
  })
})
