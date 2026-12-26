import { act, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { projectWorkspaceLayout } from "@/lib/workspace/workspace-layout-projection"
import {
  configureWorkspaceLayoutFileActivator,
  createInitialWorkspaceLayoutState,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore, type TabItem } from "@/stores/tab-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import type { WorkspaceTabRef } from "@/lib/workspace/workspace-tab-placement"

const terminalTab: TabItem = {
  kind: "terminal",
  id: "term-home",
  terminalId: "term-home",
  backendInstanceId: "backend-1",
  folderId: 1,
  initialCwd: "/project",
  shell: "/bin/bash",
  detachedFolderLabel: null,
  detachedFolderPath: null,
  title: "Terminal",
  isPinned: true,
}

function LayoutConsumer() {
  const mode = projectWorkspaceLayout(useWorkspaceLayoutStore(), {
    primaryTabs: useTabStore((state) => state.tabs),
    rawPrimaryTabs: useTabStore((state) => state.rawTabs),
    fileTabs: useWorkspaceFileStore((state) => state.fileTabs),
    activeFolderId: useAppWorkspaceStore((state) => state.activeFolderId),
    allFolders: useAppWorkspaceStore((state) => state.allFolders),
  }).mode
  return <output data-testid="mode">{mode}</output>
}

describe("workspace layout store", () => {
  beforeEach(() => {
    window.localStorage.removeItem("berth:workspace-tab-placement:v2")
    window.localStorage.removeItem("berth:workspace-tab-order:v2")
    configureWorkspaceLayoutFileActivator(null)
    useWorkspaceLayoutStore.setState({
      ...createInitialWorkspaceLayoutState(),
      placementByScope: {},
      tabOrderByScope: {},
    })
    useWorkspaceFileStore.getState().reset()
    useAppWorkspaceStore.setState({ activeFolderId: 1, allFolders: [] })
    useTabStore.setState({
      tabs: [terminalTab],
      rawTabs: [terminalTab],
      activeTabId: terminalTab.id,
    })
  })

  afterEach(() => {
    configureWorkspaceLayoutFileActivator(null)
  })

  it("projects placement by folder scope without changing tab ownership", () => {
    const ref: WorkspaceTabRef = {
      kind: "primary",
      id: terminalTab.id,
      type: terminalTab.kind,
    }
    act(() => useWorkspaceLayoutStore.getState().moveWorkspaceTab(ref, "files"))

    const state = useWorkspaceLayoutStore.getState()
    expect(state.placementByScope["project:1"]?.["primary:term-home"]).toBe(
      "files"
    )
    expect(
      window.localStorage.getItem("berth:workspace-tab-placement:v2")
    ).toContain('"primary:term-home":"files"')
    expect(useTabStore.getState().rawTabs).toEqual([terminalTab])
    const projection = projectWorkspaceLayout(state, {
      primaryTabs: [terminalTab],
      rawPrimaryTabs: [terminalTab],
      fileTabs: [],
      activeFolderId: 1,
      allFolders: [],
    })
    expect(projection.mode).toBe("fusion")
    expect(projection.tabsByPane.files).toEqual([ref])
  })

  it("drops a tab at a strip position, in its own or another pane", () => {
    const terminals = ["a", "b", "c"].map((id) => ({
      ...terminalTab,
      id: `term-${id}`,
      terminalId: `term-${id}`,
      isPinned: false,
    }))
    useTabStore.setState({ tabs: terminals, rawTabs: terminals })
    const ref = (id: string): WorkspaceTabRef => ({
      kind: "primary",
      id: `term-${id}`,
      type: "terminal",
    })
    const paneIds = (pane: "conversation" | "files") =>
      projectWorkspaceLayout(useWorkspaceLayoutStore.getState(), {
        primaryTabs: terminals,
        rawPrimaryTabs: terminals,
        fileTabs: [],
        activeFolderId: 1,
        allFolders: [],
      }).tabsByPane[pane].map((tab) => tab.id)

    act(() =>
      useWorkspaceLayoutStore
        .getState()
        .dropWorkspaceTab(ref("c"), "conversation", 0)
    )
    expect(paneIds("conversation")).toEqual(["term-c", "term-a", "term-b"])

    act(() =>
      useWorkspaceLayoutStore
        .getState()
        .dropWorkspaceTab(ref("b"), "files", null)
    )
    act(() =>
      useWorkspaceLayoutStore.getState().dropWorkspaceTab(ref("a"), "files", 0)
    )
    expect(paneIds("files")).toEqual(["term-a", "term-b"])
    expect(paneIds("conversation")).toEqual(["term-c"])
    expect(useWorkspaceLayoutStore.getState().activeWorkspaceTab?.id).toBe(
      "term-a"
    )
  })

  it("keeps a global tab active after opening it", () => {
    act(() => {
      useWorkspaceLayoutStore.getState().openGlobalTab("settings")
    })

    expect(useWorkspaceLayoutStore.getState().activeWorkspaceTab).toEqual({
      kind: "global",
      id: "settings",
    })
  })

  it("renders a consumer from the projection rather than a provider", () => {
    const { getByTestId } = render(<LayoutConsumer />)
    expect(getByTestId("mode").textContent).toBe("conversation")

    act(() =>
      useWorkspaceLayoutStore
        .getState()
        .moveWorkspaceTab(
          { kind: "primary", id: terminalTab.id, type: terminalTab.kind },
          "files"
        )
    )
    expect(getByTestId("mode").textContent).toBe("fusion")
  })

  it("drives file activation through the injected activator only", () => {
    const fileTab = {
      id: "file:x",
      kind: "file",
      folderId: 1,
    } as never
    useWorkspaceFileStore.setState({ fileTabs: [fileTab] })
    const activate = vi.fn(() => true)
    configureWorkspaceLayoutFileActivator(activate)

    const store = useWorkspaceLayoutStore.getState()
    act(() => store.openGlobalTab("settings"))
    let activated = false
    act(() => {
      activated = useWorkspaceLayoutStore.getState().activateFileTab("file:x")
    })
    expect(activated).toBe(true)

    // 激活语义单一来源：只通过注入回调触达文件域。
    expect(activate).toHaveBeenCalledTimes(1)
    expect(activate).toHaveBeenCalledWith({
      tabId: "file:x",
      scope: 1,
      folders: [],
    })
    const state = useWorkspaceLayoutStore.getState()
    // 布局侧副作用：自 global 激活时记忆返回目标 + 选中态收敛。
    expect(state.globalTabReturn).toEqual({
      kind: "file",
      id: "file:x",
      type: "file",
    })
    expect(state.activeWorkspaceTab).toEqual({
      kind: "file",
      id: "file:x",
      type: "file",
    })
    expect(state.activePane).toBe("files")
    expect(state.activeTabByPane.files).toEqual({
      kind: "file",
      id: "file:x",
      type: "file",
    })
  })

  it("离开设置：回到之前的 tab 并让出中间；没有可回的就留空，设置还能点回", () => {
    const store = () => useWorkspaceLayoutStore.getState()
    const shown = () => {
      const { activeWorkspaceTab, activeTabByPane, globalTabs } =
        projectWorkspaceLayout(store(), {
          primaryTabs: useTabStore.getState().tabs,
          rawPrimaryTabs: useTabStore.getState().rawTabs,
          fileTabs: useWorkspaceFileStore.getState().fileTabs,
          activeFolderId: 1,
          allFolders: [],
        })
      return {
        focus: activeWorkspaceTab?.id ?? null,
        files: activeTabByPane.files?.id ?? null,
        open: globalTabs.length,
      }
    }
    const terminal = { kind: "primary", id: terminalTab.id } as const

    // 从终端进的设置：焦点回终端，设置不再盖着中间
    store().selectWorkspaceTab(terminal)
    store().openGlobalTab("settings")
    store().leaveGlobalTab()
    expect(shown()).toEqual({ focus: "term-home", files: null, open: 1 })

    // 焦点在终端、设置并排开着：不算离开
    store().selectWorkspaceTab({ kind: "global", id: "settings" })
    expect(shown().files).toBe("settings")
    store().selectWorkspaceTab(terminal)
    store().leaveGlobalTab()
    expect(shown().files).toBe("settings")

    // 之前的 tab 已关、什么都没有：留空，设置点得回
    store().selectWorkspaceTab({ kind: "global", id: "settings" })
    useTabStore.setState({ tabs: [], rawTabs: [], activeTabId: null })
    store().leaveGlobalTab()
    expect(shown()).toEqual({ focus: null, files: null, open: 1 })
    store().selectWorkspaceTab({ kind: "global", id: "settings" })
    expect(shown().files).toBe("settings")

    // 中间还有文件：换回正在看的那个
    configureWorkspaceLayoutFileActivator(() => true)
    useWorkspaceFileStore.setState({
      fileTabs: ["file:a", "file:b"].map((id) => ({
        id,
        kind: "file",
        folderId: 1,
      })) as never,
      activeFileTabId: "file:b",
    })
    store().leaveGlobalTab()
    expect(shown()).toEqual({ focus: "file:b", files: "file:b", open: 1 })
  })

  it("returns false without an activator and keeps state untouched", () => {
    const before = useWorkspaceLayoutStore.getState().activeWorkspaceTab
    expect(useWorkspaceLayoutStore.getState().activateFileTab("file:x")).toBe(
      false
    )
    expect(useWorkspaceLayoutStore.getState().activeWorkspaceTab).toBe(before)
  })

  it("adoptFileActivation applies layout effects without re-entering the file domain", () => {
    const fileTab = {
      id: "file:y",
      kind: "file",
      folderId: 1,
    } as never
    useWorkspaceFileStore.setState({ fileTabs: [fileTab] })
    const activate = vi.fn(() => true)
    configureWorkspaceLayoutFileActivator(activate)
    const store = useWorkspaceLayoutStore.getState()
    act(() => store.openGlobalTab("settings"))

    act(() => useWorkspaceLayoutStore.getState().adoptFileActivation("file:y"))

    // 运行时已完成文件域激活后回调此方法；不再反向触发注入的激活器。
    expect(activate).not.toHaveBeenCalled()
    const state = useWorkspaceLayoutStore.getState()
    expect(state.globalTabReturn).toEqual({
      kind: "file",
      id: "file:y",
      type: "file",
    })
    expect(state.activeWorkspaceTab).toEqual({
      kind: "file",
      id: "file:y",
      type: "file",
    })
  })

  it("allows selecting a pinned primary tab created in another folder scope", () => {
    const foreignPinnedTab: TabItem = {
      kind: "terminal",
      id: "terminal:term-other-project",
      terminalId: "term-other-project",
      backendInstanceId: "b-instance",
      folderId: 2,
      title: "Foreign Terminal",
      initialCwd: "/repo",
      shell: "bash",
      detachedFolderLabel: null,
      detachedFolderPath: null,
      isPinned: true,
    }
    useAppWorkspaceStore.setState({ activeFolderId: 1, allFolders: [] })
    useTabStore.setState({
      tabs: [terminalTab, foreignPinnedTab],
      rawTabs: [terminalTab, foreignPinnedTab],
      activeTabId: terminalTab.id,
    })

    const ref: WorkspaceTabRef = {
      kind: "primary",
      id: foreignPinnedTab.id,
      type: foreignPinnedTab.kind,
    }
    act(() => {
      useWorkspaceLayoutStore.getState().selectWorkspaceTab(ref)
    })

    expect(useWorkspaceLayoutStore.getState().activeWorkspaceTab).toEqual(ref)
    expect(useTabStore.getState().activeTabId).toBe(foreignPinnedTab.id)
    // activeFolderId remains folder 1 without unnecessary project jumping
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
  })
})

it("mobile shows a fixed layout without forgetting the desktop placement", () => {
  const readme = { id: "readme", kind: "file", folderId: 1 } as never
  const notes = { id: "notes", kind: "file", folderId: 1 } as never
  const desktop = {
    "primary:term-home": "files",
    "file:readme": "files",
    "file:notes": "files-split",
  } as const
  useWorkspaceLayoutStore.setState({
    placementByScope: { "project:1": { ...desktop } },
  })
  const project = (mobile: boolean) =>
    projectWorkspaceLayout(useWorkspaceLayoutStore.getState(), {
      primaryTabs: [terminalTab],
      rawPrimaryTabs: [terminalTab],
      fileTabs: [readme, notes],
      activeFolderId: 1,
      allFolders: [],
      mobile,
    })
  const ids = (mobile: boolean) =>
    Object.fromEntries(
      Object.entries(project(mobile).tabsByPane).map(([pane, tabs]) => [
        pane,
        tabs.map((tab) => tab.id),
      ])
    )

  // 拖窄：右栏并回主区，终端回辅助面板。
  act(() => useAppUiStore.getState().setMobileLayout(true))
  expect(ids(true)).toEqual({
    conversation: ["term-home"],
    files: ["readme", "notes"],
    "files-split": [],
  })
  // 拉宽：存下的桌面位置没动，分栏原样回来。
  act(() => useAppUiStore.getState().setMobileLayout(false))
  expect(useWorkspaceLayoutStore.getState().placementByScope).toEqual({
    "project:1": desktop,
  })
  expect(ids(false)).toEqual({
    conversation: [],
    files: ["term-home", "readme"],
    "files-split": ["notes"],
  })
})
