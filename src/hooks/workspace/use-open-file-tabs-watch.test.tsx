import { renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useOpenFileTabsWatch } from "./use-open-file-tabs-watch"
import type {
  FileWorkspaceTab,
  ResourceFileWorkspaceTab,
  TextFileWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import { workspaceFileRuntime } from "@/lib/workspace/workspace-file-runtime"
import * as workspaceStateStore from "@/hooks/workspace/use-workspace-state-store"

function textTabFixture(
  id: string,
  path: string,
  overrides: Partial<TextFileWorkspaceTab> = {}
): TextFileWorkspaceTab {
  return {
    id,
    kind: "file",
    dataMode: "text",
    previewKind: "text",
    folderId: 1,
    title: id,
    description: path,
    path,
    language: "typescript",
    content: "console.log(1)",
    savedContent: "console.log(1)",
    isDirty: false,
    etag: "e1",
    mtimeMs: 1,
    readonly: false,
    lineEnding: "lf",
    loading: false,
    saveState: "idle",
    saveError: null,
    ...overrides,
  }
}

function resourceTabFixture(
  id: string,
  path: string,
  kind: "pdf" | "office" | "image"
): ResourceFileWorkspaceTab {
  return {
    id,
    kind: "file",
    dataMode: "resource",
    folderId: 1,
    title: id,
    description: path,
    path,
    preview:
      kind === "image"
        ? { kind: "image", revision: 0, blob: null }
        : { kind, revision: 0 },
    readonly: true,
    loading: false,
    saveState: "idle",
    saveError: null,
  }
}

describe("useOpenFileTabsWatch", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it("closes clean tabs when inspectExternalChange reports missing", async () => {
    let subscriber:
      | ((envelope: { changed_paths: string[]; kind?: string }) => void)
      | null = null
    vi.spyOn(workspaceStateStore, "getWorkspaceStateStore").mockReturnValue({
      acquire: vi.fn(() => 1),
      release: vi.fn(),
      subscribeEnvelopes: vi.fn((cb) => {
        subscriber = cb
        return () => {}
      }),
    } as never)

    const tab = textTabFixture("t1", "/repo/src/app.ts")
    const closeFileTab = vi.fn()
    const rejectFileTab = vi.fn()
    const markTabsStale = vi.fn()

    vi.spyOn(workspaceFileRuntime, "inspectExternalChange").mockResolvedValue({
      kind: "missing",
      path: "/repo/src/app.ts",
      error: "File does not exist",
    })

    renderHook(() =>
      useOpenFileTabsWatch({
        fileTabs: [tab],
        fileTabsRef: { current: [tab] },
        activeFileTabIdRef: { current: "t1" },
        activeFileTab: tab,
        allFolders: [{ id: 1, path: "/repo" }],
        openFilePreview: vi.fn(),
        closeFileTab,
        bumpResourceRevision: vi.fn(),
        applyExternalReload: vi.fn(),
        markTabsStale,
        markTabsStaleBatch: vi.fn(),
        rejectFileTab,
        enqueueExternalConflict: vi.fn(),
        consumeSelfWriteEcho: vi.fn(() => false),
      })
    )

    expect(subscriber).toBeTruthy()
    // 断言存在后非空调用：赋值在 mock 回调里，TS 窄化为 null 报不可调用
    subscriber!({ changed_paths: ["src/app.ts"] })

    await waitFor(() => {
      expect(closeFileTab).toHaveBeenCalledWith("t1")
    })
    expect(rejectFileTab).not.toHaveBeenCalled()
  })

  it("marks dirty tabs stale without closing when inspectExternalChange reports missing", async () => {
    let subscriber:
      | ((envelope: { changed_paths: string[]; kind?: string }) => void)
      | null = null
    vi.spyOn(workspaceStateStore, "getWorkspaceStateStore").mockReturnValue({
      acquire: vi.fn(() => 1),
      release: vi.fn(),
      subscribeEnvelopes: vi.fn((cb) => {
        subscriber = cb
        return () => {}
      }),
    } as never)

    const tab = textTabFixture("t1", "/repo/src/app.ts", { isDirty: true })
    const closeFileTab = vi.fn()
    const rejectFileTab = vi.fn()
    const markTabsStale = vi.fn()

    vi.spyOn(workspaceFileRuntime, "inspectExternalChange").mockResolvedValue({
      kind: "missing",
      path: "/repo/src/app.ts",
      error: "File does not exist",
    })

    renderHook(() =>
      useOpenFileTabsWatch({
        fileTabs: [tab],
        fileTabsRef: { current: [tab] },
        activeFileTabIdRef: { current: "t1" },
        activeFileTab: tab,
        allFolders: [{ id: 1, path: "/repo" }],
        openFilePreview: vi.fn(),
        closeFileTab,
        bumpResourceRevision: vi.fn(),
        applyExternalReload: vi.fn(),
        markTabsStale,
        markTabsStaleBatch: vi.fn(),
        rejectFileTab,
        enqueueExternalConflict: vi.fn(),
        consumeSelfWriteEcho: vi.fn(() => false),
      })
    )

    expect(subscriber).toBeTruthy()
    // 断言存在后非空调用：赋值在 mock 回调里，TS 窄化为 null 报不可调用
    subscriber!({ changed_paths: ["src/app.ts"] })

    await waitFor(() => {
      expect(markTabsStale).toHaveBeenCalledWith("/repo/src/app.ts")
    })
    expect(closeFileTab).not.toHaveBeenCalled()
  })

  it("tabs anywhere in one project share a single paths-only stream on the project root", async () => {
    let subscriber:
      | ((envelope: { changed_paths: string[]; kind?: string }) => void)
      | null = null
    const acquire = vi.fn(() => 1)
    const getStore = vi
      .spyOn(workspaceStateStore, "getWorkspaceStateStore")
      .mockReturnValue({
        acquire,
        release: vi.fn(),
        subscribeEnvelopes: vi.fn((cb) => {
          subscriber = cb
          return () => {}
        }),
      } as never)

    const shallow = textTabFixture("t1", "/repo/README.md")
    const deep = textTabFixture("t2", "/repo/src/lib/deep/x.ts")
    const outside = textTabFixture("t3", "/elsewhere/y.ts")
    const markTabsStaleBatch = vi.fn()
    const tabs = [shallow, deep, outside]

    renderHook(() =>
      useOpenFileTabsWatch({
        fileTabs: tabs,
        fileTabsRef: { current: tabs },
        activeFileTabIdRef: { current: "t1" },
        activeFileTab: shallow,
        allFolders: [{ id: 1, path: "/repo" }],
        openFilePreview: vi.fn(),
        closeFileTab: vi.fn(),
        bumpResourceRevision: vi.fn(),
        applyExternalReload: vi.fn(),
        markTabsStale: vi.fn(),
        markTabsStaleBatch,
        rejectFileTab: vi.fn(),
        enqueueExternalConflict: vi.fn(),
        consumeSelfWriteEcho: vi.fn(() => false),
      })
    )

    // 不按父目录各起一条：整个项目一条，且只要变更路径
    expect(getStore.mock.calls).toEqual([["/repo"]])
    expect(acquire).toHaveBeenCalledWith("paths")

    subscriber!({ changed_paths: ["src/lib/deep/x.ts"] })
    await waitFor(() => {
      expect(markTabsStaleBatch).toHaveBeenCalledWith([
        "/repo/src/lib/deep/x.ts",
      ])
    })
  })

  it("a root containing other projects is not watched as a whole", async () => {
    const getStore = vi
      .spyOn(workspaceStateStore, "getWorkspaceStateStore")
      .mockReturnValue({
        acquire: vi.fn(() => 1),
        release: vi.fn(),
        subscribeEnvelopes: vi.fn(() => () => {}),
      } as never)

    const inHome = textTabFixture("t1", "/home/me/.app/notes/a.ts")
    const inProject = textTabFixture("t2", "/home/me/repo/src/x.ts")
    const tabs = [inHome, inProject]

    renderHook(() =>
      useOpenFileTabsWatch({
        fileTabs: tabs,
        fileTabsRef: { current: tabs },
        activeFileTabIdRef: { current: "t1" },
        activeFileTab: inHome,
        allFolders: [
          { id: 1, path: "/home/me" },
          { id: 2, path: "/home/me/repo" },
        ],
        openFilePreview: vi.fn(),
        closeFileTab: vi.fn(),
        bumpResourceRevision: vi.fn(),
        applyExternalReload: vi.fn(),
        markTabsStale: vi.fn(),
        markTabsStaleBatch: vi.fn(),
        rejectFileTab: vi.fn(),
        enqueueExternalConflict: vi.fn(),
        consumeSelfWriteEcho: vi.fn(() => false),
      })
    )

    expect(getStore.mock.calls).toEqual([
      ["/home/me/.app/notes"],
      ["/home/me/repo"],
    ])
  })

  it("converges background text, PDF, office and image tabs immediately when removed_paths arrive", async () => {
    let subscriber:
      | ((envelope: {
          changed_paths: string[]
          removed_paths?: string[]
          kind?: string
        }) => void)
      | null = null
    vi.spyOn(workspaceStateStore, "getWorkspaceStateStore").mockReturnValue({
      acquire: vi.fn(() => 1),
      release: vi.fn(),
      subscribeEnvelopes: vi.fn((cb) => {
        subscriber = cb
        return () => {}
      }),
    } as never)

    const active = textTabFixture("t-active", "/repo/keep.ts")
    const bgText = textTabFixture("t-bg", "/repo/docs/notes.md")
    const pdf = resourceTabFixture("t-pdf", "/repo/docs/spec.pdf", "pdf")
    const office = resourceTabFixture("t-office", "/repo/report.docx", "office")
    const image = resourceTabFixture("t-img", "/repo/docs/pic.png", "image")
    const tabs: FileWorkspaceTab[] = [active, bgText, pdf, office, image]
    const handleFilesMissing = vi.fn()
    const bumpResourceRevision = vi.fn()
    const markTabsStaleBatch = vi.fn()

    renderHook(() =>
      useOpenFileTabsWatch({
        fileTabs: tabs,
        fileTabsRef: { current: tabs },
        activeFileTabIdRef: { current: active.id },
        activeFileTab: active,
        allFolders: [{ id: 1, path: "/repo" }],
        openFilePreview: vi.fn(),
        closeFileTab: vi.fn(),
        handleFilesMissing,
        bumpResourceRevision,
        applyExternalReload: vi.fn(),
        markTabsStale: vi.fn(),
        markTabsStaleBatch,
        rejectFileTab: vi.fn(),
        enqueueExternalConflict: vi.fn(),
        consumeSelfWriteEcho: vi.fn(() => false),
      })
    )

    // 删除目录 `docs` 与单个文件 `report.docx`
    subscriber!({
      changed_paths: ["docs", "report.docx"],
      removed_paths: ["docs", "report.docx"],
      kind: "fs_delta",
    })

    await waitFor(() => {
      expect(handleFilesMissing).toHaveBeenCalledWith([
        "/repo/docs/notes.md",
        "/repo/docs/spec.pdf",
        "/repo/report.docx",
        "/repo/docs/pic.png",
      ])
    })
    expect(bumpResourceRevision).not.toHaveBeenCalled()
    expect(markTabsStaleBatch).not.toHaveBeenCalled()
  })

  it("checks disk existence on overflow/fullScan events and converges vanished tabs", async () => {
    let subscriber:
      | ((envelope: {
          changed_paths: string[]
          removed_paths?: string[]
          kind?: string
        }) => void)
      | null = null
    vi.spyOn(workspaceStateStore, "getWorkspaceStateStore").mockReturnValue({
      acquire: vi.fn(() => 1),
      release: vi.fn(),
      subscribeEnvelopes: vi.fn((cb) => {
        subscriber = cb
        return () => {}
      }),
    } as never)

    const kept = textTabFixture("t-kept", "/repo/kept.ts")
    const gonePdf = resourceTabFixture("t-gone", "/repo/gone.pdf", "pdf")
    const tabs: FileWorkspaceTab[] = [kept, gonePdf]
    const handleFilesMissing = vi.fn()
    const checkMissingFiles = vi.fn(async () => ["/repo/gone.pdf"])
    const bumpResourceRevision = vi.fn()

    renderHook(() =>
      useOpenFileTabsWatch({
        fileTabs: tabs,
        fileTabsRef: { current: tabs },
        activeFileTabIdRef: { current: kept.id },
        activeFileTab: kept,
        allFolders: [{ id: 1, path: "/repo" }],
        openFilePreview: vi.fn(),
        closeFileTab: vi.fn(),
        handleFilesMissing,
        checkMissingFiles,
        bumpResourceRevision,
        applyExternalReload: vi.fn(),
        markTabsStale: vi.fn(),
        markTabsStaleBatch: vi.fn(),
        rejectFileTab: vi.fn(),
        enqueueExternalConflict: vi.fn(),
        consumeSelfWriteEcho: vi.fn(() => false),
      })
    )

    vi.spyOn(workspaceFileRuntime, "inspectExternalChange").mockResolvedValue({
      kind: "none",
    })

    subscriber!({ changed_paths: [], kind: "resync_hint" })

    await waitFor(() => {
      expect(checkMissingFiles).toHaveBeenCalledWith([
        "/repo/kept.ts",
        "/repo/gone.pdf",
      ])
      expect(handleFilesMissing).toHaveBeenCalledWith(["/repo/gone.pdf"])
    })
    expect(bumpResourceRevision).not.toHaveBeenCalledWith("/repo/gone.pdf")
  })

  it("checks existence for unwatched resource tabs on activation", async () => {
    const outsidePdf = resourceTabFixture(
      "t-outside-pdf",
      "/tmp/external.pdf",
      "pdf"
    )
    const handleFilesMissing = vi.fn()
    const checkMissingFiles = vi.fn(async () => ["/tmp/external.pdf"])

    renderHook(() =>
      useOpenFileTabsWatch({
        fileTabs: [outsidePdf],
        fileTabsRef: { current: [outsidePdf] },
        activeFileTabIdRef: { current: outsidePdf.id },
        activeFileTab: outsidePdf,
        allFolders: [{ id: 1, path: "/repo" }],
        openFilePreview: vi.fn(),
        closeFileTab: vi.fn(),
        handleFilesMissing,
        checkMissingFiles,
        bumpResourceRevision: vi.fn(),
        applyExternalReload: vi.fn(),
        markTabsStale: vi.fn(),
        markTabsStaleBatch: vi.fn(),
        rejectFileTab: vi.fn(),
        enqueueExternalConflict: vi.fn(),
        consumeSelfWriteEcho: vi.fn(() => false),
      })
    )

    await waitFor(() => {
      expect(checkMissingFiles).toHaveBeenCalledWith(["/tmp/external.pdf"])
      expect(handleFilesMissing).toHaveBeenCalledWith(["/tmp/external.pdf"])
    })
  })
})
