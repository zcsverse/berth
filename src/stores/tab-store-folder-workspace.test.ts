import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FolderWorkspaceResume } from "@/lib/workspace/folder-workspace-resume"
import {
  getFolderActivationGeneration,
  getFolderWorkspaceResume,
  resetTabStore,
  runRecoveryOnce,
  useTabStore,
} from "./tab-store"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"
import type { TabItemInternal } from "./tab-store"
import type { TerminalTab } from "@/lib/workspace/primary-tabs"
import { useAppUiStore } from "./app-ui-store"
import type { FolderDetail } from "@/lib/types"
import { saveLastActiveContext } from "@/lib/workspace/last-active-context-storage"

function seedFolders(ids: number[]) {
  const folders: FolderDetail[] = ids.map((id) => ({
    id,
    name: `folder-${id}`,
    path: `/folder-${id}`,
    git_branch: null,
    default_agent_type: null,
    last_opened_at: "2026-08-22T00:00:00Z",
    sort_order: id,
    color: "inherit",
    project: null,
    kind: "regular",
  }))
  useAppWorkspaceStore.setState({
    folders,
    allFolders: folders,
    foldersHydrated: true,
  })
}

function conversationTab(
  folderId: number,
  conversationId: number
): TabItemInternal {
  return {
    kind: "conversation",
    id: `conv-${folderId}-codex-${conversationId}`,
    folderId,
    conversationId,
    agentType: "codex",
    title: `conv ${conversationId}`,
    isPinned: true,
  }
}

function terminalTab(folderId: number, terminalId: string): TabItemInternal {
  return {
    kind: "terminal",
    id: `terminal:${terminalId}`,
    terminalId,
    backendInstanceId: "backend",
    folderId,
    title: terminalId,
    initialCwd: "/repo",
    shell: "/bin/bash",
    detachedFolderLabel: null,
    detachedFolderPath: null,
    isPinned: true,
  }
}

beforeEach(() => {
  resetAppWorkspaceStore()
  seedFolders([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  resetTabStore()
})

afterEach(() => {
  resetTabStore()
  resetAppWorkspaceStore()
})

describe("activateFolderWorkspace", () => {
  it("keeps activeTabId null on first visit to a folder with no tabs", () => {
    const openFolder = vi.spyOn(useAppWorkspaceStore.getState(), "openFolder")

    useTabStore.getState().activateFolderWorkspace(7)

    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(useTabStore.getState().rawTabs).toEqual([])
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(7)
    expect(openFolder).not.toHaveBeenCalled()
  })

  it("returns to the last conversation tab after switching away", () => {
    const conversation = conversationTab(1, 11)
    useTabStore.setState({
      rawTabs: [conversation],
      activeTabId: conversation.id,
    })

    useTabStore.getState().activateFolderWorkspace(2)
    expect(useTabStore.getState().activeTabId).toBeNull()

    useTabStore.getState().activateFolderWorkspace(1)
    expect(useTabStore.getState().activeTabId).toBe(conversation.id)
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
  })

  it("applies folder chrome in the same turn as the tab switch", () => {
    const apply = vi.fn()
    useTabStore.getState().setSideEffects({
      applyFolderWorkspace: apply,
    })
    const conversation = conversationTab(1, 11)
    useTabStore.setState({
      rawTabs: [conversation],
      activeTabId: conversation.id,
    })
    apply.mockClear()
    useTabStore.getState().rememberFolderWorkspace(1, {
      primaryTabId: conversation.id,
      pane: "file",
    })

    useTabStore.getState().activateFolderWorkspace(1)

    expect(useTabStore.getState().activeTabId).toBe(conversation.id)
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
    expect(apply).toHaveBeenCalledWith({
      folderId: 1,
      pane: "file",
    })
  })

  it("returns to the last terminal tab after switching away", () => {
    const terminal = terminalTab(3, "term-3")
    useTabStore.setState({
      rawTabs: [terminal],
      activeTabId: terminal.id,
    })

    useTabStore.getState().activateFolderWorkspace(4)
    useTabStore.getState().activateFolderWorkspace(3)

    expect(useTabStore.getState().activeTabId).toBe(terminal.id)
  })

  it("clears active tab when the resume tab is closed", () => {
    const conversation = conversationTab(5, 51)
    useTabStore.setState({
      rawTabs: [conversation],
      activeTabId: conversation.id,
    })
    useTabStore.setState({
      rawTabs: [],
    })

    useTabStore.getState().activateFolderWorkspace(5)

    expect(useTabStore.getState().activeTabId).toBeNull()
  })

  it("increments activation generation on each switch", () => {
    const start = getFolderActivationGeneration()
    useTabStore.getState().activateFolderWorkspace(8)
    useTabStore.getState().activateFolderWorkspace(9)
    expect(getFolderActivationGeneration()).toBe(start + 2)
  })

  it("clears recorded resume on resetTabStore", () => {
    useTabStore.getState().rememberFolderWorkspace(6, {
      primaryTabId: "conv-6",
      pane: "conversation",
    })

    resetTabStore()
    expect(getFolderWorkspaceResume(6)).toBeNull()
  })

  it("does not create extra tabs when entering a folder that only has a terminal", () => {
    const terminal = terminalTab(3, "term-3")
    useTabStore.setState({
      rawTabs: [terminal],
      activeTabId: terminal.id,
    })

    useTabStore.getState().activateFolderWorkspace(3)

    expect(useTabStore.getState().rawTabs.map((tab) => tab.id)).toEqual([
      terminal.id,
    ])
    expect(useTabStore.getState().activeTabId).toBe(terminal.id)
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(3)
  })

  it("does not activate another project's tab when closing a session", () => {
    const first = conversationTab(1, 11)
    const second = conversationTab(2, 21)
    useAppWorkspaceStore.getState().setActiveFolderId(1)
    useTabStore.setState({
      rawTabs: [first, second],
      activeTabId: first.id,
    })

    useTabStore.getState().closeTab(first.id)

    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
    expect(useTabStore.getState().rawTabs.map((tab) => tab.id)).toEqual([
      second.id,
    ])
  })

  it("leaves activeTabId null instead of jumping to another folder when the only tab closes", () => {
    const first = conversationTab(1, 11)
    const second = conversationTab(2, 21)
    useAppWorkspaceStore.getState().setActiveFolderId(1)
    useTabStore.setState({
      rawTabs: [first, second],
      activeTabId: first.id,
    })

    useTabStore.getState().closeTab(first.id)

    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
    expect(
      useTabStore.getState().rawTabs.some((tab) => tab.id === second.id)
    ).toBe(true)
  })

  it("stores a pane write-back without changing the active tab", () => {
    const conversation = conversationTab(10, 101)
    useTabStore.setState({
      rawTabs: [conversation],
      activeTabId: conversation.id,
    })
    const resume: FolderWorkspaceResume = {
      primaryTabId: conversation.id,
      pane: "file",
    }
    useTabStore.getState().rememberFolderWorkspace(10, resume)

    expect(getFolderWorkspaceResume(10)).toEqual(resume)
    expect(useTabStore.getState().activeTabId).toBe(conversation.id)
  })

  it("retains the current active folder when switching to a pinned tab from another folder", () => {
    const pinnedConv = conversationTab(2, 22)
    pinnedConv.isPinned = true
    const currentConv = conversationTab(1, 11)
    currentConv.isPinned = false

    useAppWorkspaceStore.getState().setActiveFolderId(1)
    useTabStore.setState({
      rawTabs: [currentConv, pinnedConv],
      activeTabId: currentConv.id,
    })

    useTabStore.getState().switchTab(pinnedConv.id)

    expect(useTabStore.getState().activeTabId).toBe(pinnedConv.id)
    // Active folder stays at 1 because the target tab is pinned
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
  })

  it("switches active folder when switching to an unpinned tab in another folder", () => {
    const unpinnedConv = conversationTab(2, 22)
    unpinnedConv.isPinned = false

    useAppWorkspaceStore.getState().setActiveFolderId(1)
    useTabStore.setState({
      rawTabs: [unpinnedConv],
      activeTabId: null,
    })

    useTabStore.getState().switchTab(unpinnedConv.id)

    expect(useTabStore.getState().activeTabId).toBe(unpinnedConv.id)
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(2)
  })

  it("removes terminal tab when calling closeTab", () => {
    const term = terminalTab(1, "term-1")
    useTabStore.setState({
      rawTabs: [term],
      activeTabId: term.id,
    })

    useTabStore.getState().closeTab(term.id)

    expect(
      useTabStore.getState().rawTabs.some((tab) => tab.id === term.id)
    ).toBe(false)
  })
})

describe("reload recovery", () => {
  it("returns to the last project even if tabs hydrate before recovery runs", () => {
    saveLastActiveContext({ folderId: 7, isChat: false })

    // tabs 先到、终端清单未到：这时的空状态不能覆盖上次位置
    useTabStore.setState({ tabsHydrated: true })
    useTabStore.getState().persistLastActiveContext()
    runRecoveryOnce()

    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(7)
  })
})

describe("folderless terminal scope", () => {
  const loose = (id: string) => ({
    ...terminalTab(1, id),
    folderId: null,
    isPinned: false,
  })
  const setup = () => {
    const project = { ...terminalTab(1, "project"), isPinned: false }
    const device = loose("loose")
    useAppWorkspaceStore.getState().setActiveFolderId(1)
    useTabStore.setState({
      rawTabs: [device, project] as TabItemInternal[],
      activeTabId: project.id,
    })
    const reveal = vi.fn()
    useTabStore.getState().setSideEffects({ revealDeviceTerminal: reveal })
    return { project, device, reveal }
  }

  it("打开和切到都在设备页面显示，不离开当前项目、不换当前终端", () => {
    const { project, device, reveal } = setup()

    useTabStore.getState().switchTab(device.id)
    const opened = loose("opened")
    useTabStore.getState().openTerminalTab(opened as TerminalTab)

    expect(reveal.mock.calls.map(([tab]) => tab.id)).toEqual([
      device.id,
      opened.id,
    ])
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
    expect(useTabStore.getState().activeTabId).toBe(project.id)
  })

  it("关闭其他标签不关设备页面上的终端", () => {
    const { project, device } = setup()
    useTabStore.getState().closeOtherTabs(project.id)
    expect(useTabStore.getState().rawTabs.map((tab) => tab.id)).toEqual([
      device.id,
      project.id,
    ])
  })

  it("关闭其他标签不碰别的项目和钉住的终端", () => {
    useAppWorkspaceStore.getState().setActiveFolderId(1)
    const plain = (folderId: number, id: string) => ({
      ...terminalTab(folderId, id),
      isPinned: false,
    })
    const keep = plain(1, "keep")
    const pinned = terminalTab(1, "pinned")
    const elsewhere = plain(2, "elsewhere")
    const pinnedElsewhere = terminalTab(2, "pinned-elsewhere")
    useTabStore.setState({
      rawTabs: [
        keep,
        plain(1, "other"),
        pinned,
        elsewhere,
        pinnedElsewhere,
      ] as TabItemInternal[],
      activeTabId: keep.id,
    })

    useTabStore.getState().closeOtherTabs(keep.id)
    expect(useTabStore.getState().rawTabs.map((tab) => tab.id)).toEqual([
      keep.id,
      pinned.id,
      elsewhere.id,
      pinnedElsewhere.id,
    ])

    // 以别的项目钉过来的终端为准时，范围仍是当前项目，也不切走
    useTabStore.getState().closeOtherTabs(pinnedElsewhere.id)
    expect(useTabStore.getState().rawTabs.map((tab) => tab.id)).toEqual([
      pinned.id,
      elsewhere.id,
      pinnedElsewhere.id,
    ])
    expect(useAppWorkspaceStore.getState().activeFolderId).toBe(1)
  })

  it("钉住后回到标签组，取消钉住后不再当当前终端", () => {
    const { project, device, reveal } = setup()
    useTabStore.getState().pinTab(device.id)
    useTabStore.getState().switchTab(device.id)
    expect(reveal).not.toHaveBeenCalled()
    expect(useTabStore.getState().activeTabId).toBe(device.id)

    useTabStore.getState().pinTab(device.id)
    expect(useTabStore.getState().activeTabId).toBe(project.id)
  })
})

describe("switchTab", () => {
  it("opens the aux panel only when the tab lives there", () => {
    const terminal = { ...terminalTab(1, "term-1"), isPinned: false }
    useTabStore.setState({ rawTabs: [terminal], activeTabId: null })
    useAppWorkspaceStore.setState({ activeFolderId: 1 })
    let pane: "conversation" | "files" = "files"
    useTabStore.getState().setSideEffects({
      activateConversationPane: () => pane,
    })

    // 被拖到主区的终端：点它不展开辅助面板（手机上面板会盖住主区）。
    useAppUiStore.setState({ auxPanelOpen: false })
    useTabStore.getState().switchTab(terminal.id)
    expect(useAppUiStore.getState().auxPanelOpen).toBe(false)

    pane = "conversation"
    useTabStore.getState().switchTab(terminal.id)
    expect(useAppUiStore.getState().auxPanelOpen).toBe(true)
  })
})
