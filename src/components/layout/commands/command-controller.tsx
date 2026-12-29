"use client"

import {
  useProjectPanelStore,
  useSidebarViewStore,
  type ProjectPanelTab,
  type SidebarView,
} from "@/components/layout/sidebar/views"
import { useTodoSearch } from "@/components/todos/use-personal-todos"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useTabStore } from "@/stores/tab-store"
import { useTabActions } from "@/contexts/tab-context"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import {
  readWorkspaceLayoutProjection,
  useWorkspaceLayoutProjection,
} from "@/hooks/workspace/use-workspace-layout"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import { useOpenFolderPicker } from "@/hooks/workspace/use-open-folder-picker"

import { requestAgentLaunch } from "@/stores/agent-launch-store"
import { createAndOpenFolderTerminal } from "@/lib/terminal/create-and-open-primary-terminal"
import {
  NEXT_ATTENTION_EVENT,
  OPEN_PROJECT_SWITCHER_EVENT,
  OPEN_SESSION_SWITCHER_EVENT,
  type WorkspaceCommandId,
} from "@/components/layout/commands/commands"
import {
  WorkspaceCommandPalette,
  type WorkspaceCommandAction,
} from "@/components/layout/commands/command-palette"
import { workspaceTabKey } from "@/lib/workspace/workspace-tab-placement"
import { useGeneralSectionStore } from "@/components/settings/settings-nav"

/** 会话切换器的「最近用过」：tab id，新的在前。 */
let recentTabIds: string[] = []

/** 所有工作区命令和键盘路由的唯一入口。 */
export function WorkspaceCommandController() {
  const { activeFolder } = useActiveFolder()
  const isOpen = useAppUiStore((state) => state.sidebarOpen)
  const toggle = useAppUiStore((state) => state.toggleSidebar)
  const toggleAuxPanel = useAppUiStore((state) => state.toggleAuxPanel)
  const { closeTab } = useTabActions()
  const { hasConversationTab, hasFilesTab, hasActiveTab, auxTabCount } =
    useWorkspaceLayoutProjection((projection) => ({
      auxTabCount: projection.tabsByPane.conversation.length,
      hasConversationTab: projection.activeTabByPane.conversation != null,
      hasFilesTab: projection.activeTabByPane.files != null,
      hasActiveTab: projection.activeWorkspaceTab != null,
    }))
  const setAuxPanelOpen = useAppUiStore((state) => state.setAuxPanelOpen)
  // Collapse the aux panel when its last tab goes away; restore it if we were
  // the ones who collapsed it (e.g. switching back to a project with tabs).
  const prevAuxTabCount = useRef(auxTabCount)
  const autoCollapsed = useRef(false)
  useEffect(() => {
    const prev = prevAuxTabCount.current
    prevAuxTabCount.current = auxTabCount
    if (prev > 0 && auxTabCount === 0) {
      if (useAppUiStore.getState().auxPanelOpen) {
        autoCollapsed.current = true
        setAuxPanelOpen(false)
      }
    } else if (prev === 0 && auxTabCount > 0 && autoCollapsed.current) {
      autoCollapsed.current = false
      setAuxPanelOpen(true)
    }
  }, [auxTabCount, setAuxPanelOpen])
  const selectWorkspaceTab = useWorkspaceLayoutStore(
    (state) => state.selectWorkspaceTab
  )
  const closeGlobalTab = useWorkspaceLayoutStore(
    (state) => state.closeGlobalTab
  )
  const { closeFileTab, closeAllFileTabs } = useWorkspaceRuntimeActions()
  const tTerminal = useTranslations("Folder.terminal")
  const { openSettings } = useSettingsWorkspace()
  const { openFolderPicker, browserDialog } = useOpenFolderPicker()
  const requestFocus = useAppUiStore((state) => state.requestSearchFocus)
  const [paletteOpen, setPaletteOpen] = useState(false)

  // 这里常驻，切到其他侧栏视图时也不断
  useEffect(() => {
    const track = (tabId: string | null) => {
      if (!tabId) return
      recentTabIds = [
        tabId,
        ...recentTabIds.filter((id) => id !== tabId),
      ].slice(0, 50)
    }
    track(useTabStore.getState().activeTabId)
    return useTabStore.subscribe((state, prev) => {
      if (state.activeTabId !== prev.activeTabId) track(state.activeTabId)
    })
  }, [])

  // 项目页面都是侧栏视图；协作在任务视图里。
  const openView = useCallback(
    (view: SidebarView) => {
      useSidebarViewStore.getState().setView(view)
      if (!isOpen) toggle()
    },
    [isOpen, toggle]
  )

  // 文件 / Git 在项目视图的下方面板里：展开并切标签，不最大化
  const openPanel = useCallback(
    (tab: ProjectPanelTab) => {
      openView("projects")
      useProjectPanelStore.getState().showPanel(tab)
    },
    [openView]
  )

  const actions = useMemo<WorkspaceCommandAction[]>(() => {
    // 会话数据在侧栏项目列表里：其他视图下列表没挂载，切过去后下一帧再发事件
    const withProjectList = (fire: () => void) => {
      if (!isOpen) toggle()
      const { view, setView } = useSidebarViewStore.getState()
      if (view !== "projects") setView("projects")
      requestAnimationFrame(fire)
    }
    const switchTab = (offset: number) => {
      const { activeWorkspaceTab, paneForTab, orderedTabsByPane } =
        readWorkspaceLayoutProjection()
      if (!activeWorkspaceTab) return
      const pane = paneForTab(activeWorkspaceTab)
      const tabs = orderedTabsByPane[pane]
      const activeKey = workspaceTabKey(activeWorkspaceTab)
      const index = tabs.findIndex((tab) => workspaceTabKey(tab) === activeKey)
      if (index < 0 || tabs.length < 2) return
      const tab = tabs[(index + offset + tabs.length) % tabs.length]
      if (tab) selectWorkspaceTab(tab)
    }
    const focusPane = (pane: "conversation" | "files") => {
      const tab = readWorkspaceLayoutProjection().activeTabByPane[pane]
      if (tab) selectWorkspaceTab(tab)
    }
    return [
      {
        id: "switch_project",
        run: () => {
          if (!isOpen) toggle()
          useSidebarViewStore.getState().setView("projects")
          window.dispatchEvent(new Event(OPEN_PROJECT_SWITCHER_EVENT))
        },
      },
      { id: "open_project", run: () => void openFolderPicker() },
      {
        id: "switch_session",
        run: () =>
          withProjectList(() =>
            window.dispatchEvent(
              new CustomEvent(OPEN_SESSION_SWITCHER_EVENT, {
                detail: recentTabIds,
              })
            )
          ),
      },
      {
        id: "next_attention",
        run: () =>
          withProjectList(() =>
            window.dispatchEvent(new Event(NEXT_ATTENTION_EVENT))
          ),
      },
      {
        id: "toggle_search",
        run: () => {
          if (!isOpen) toggle()
          requestFocus()
        },
      },
      { id: "previous_tab", run: () => switchTab(-1) },
      { id: "next_tab", run: () => switchTab(1) },
      {
        id: "focus_left_pane",
        run: () => focusPane("conversation"),
        disabled: !hasConversationTab,
      },
      {
        id: "focus_right_pane",
        run: () => focusPane("files"),
        disabled: !hasFilesTab,
      },
      {
        id: "close_tab",
        disabled: !hasActiveTab,
        run: () => {
          const { activeWorkspaceTab } = readWorkspaceLayoutProjection()
          if (!activeWorkspaceTab) return
          if (activeWorkspaceTab.kind === "global")
            closeGlobalTab(activeWorkspaceTab.id)
          else if (activeWorkspaceTab.kind === "primary")
            closeTab(activeWorkspaceTab.id)
          else closeFileTab(activeWorkspaceTab.id)
        },
      },
      { id: "close_all_file_tabs", run: closeAllFileTabs },
      { id: "toggle_sidebar", run: toggle },
      { id: "toggle_aux_panel", run: toggleAuxPanel },
      {
        id: "new_conversation",
        disabled: !activeFolder,
        run: () => {
          if (activeFolder) {
            requestAgentLaunch({
              folderId: activeFolder.id,
              workingDirectory: activeFolder.path,
            })
          }
        },
      },
      {
        id: "new_terminal",
        disabled: !activeFolder,
        run: () => {
          if (activeFolder) {
            void createAndOpenFolderTerminal(
              {
                cwd: activeFolder.path,
                folderId: activeFolder.id,
              },
              tTerminal
            )
          }
        },
      },
      { id: "open_settings", run: openSettings },
      { id: "open_files", run: () => openPanel("files") },
      {
        id: "open_git",
        run: () => {
          const { tab } = useProjectPanelStore.getState()
          openPanel(tab === "files" ? "changes" : tab)
        },
      },
      { id: "open_berth_tasks", run: () => openView("tasks") },
      { id: "open_group", run: () => openView("group") },
      {
        id: "search_todos",
        run: () => {
          useTodoSearch.setState({ query: "" })
          openView("tasks")
        },
      },
      {
        id: "open_settings_appearance",
        run: () => openSettings("appearance"),
      },
      {
        id: "open_settings_model_providers",
        run: () => openSettings("model-providers"),
      },
      {
        id: "open_settings_version_control",
        // Git 程序与账号在 高级 → Git。
        run: () => {
          useGeneralSectionStore.setState({ section: "git" })
          openSettings("advanced")
        },
      },
      {
        id: "open_settings_advanced",
        run: () => openSettings("advanced"),
      },
    ]
  }, [
    activeFolder,
    closeAllFileTabs,
    closeFileTab,
    closeGlobalTab,
    closeTab,
    isOpen,
    openFolderPicker,
    tTerminal,
    openView,
    openPanel,
    openSettings,
    hasActiveTab,
    hasConversationTab,
    hasFilesTab,
    requestFocus,
    selectWorkspaceTab,
    toggle,
    toggleAuxPanel,
  ])

  const actionById = useMemo(
    () => new Map(actions.map((action) => [action.id, action])),
    [actions]
  )
  const run = useCallback(
    (id: WorkspaceCommandId) => {
      const action = actionById.get(id)
      if (action && !action.disabled) action.run()
    },
    [actionById]
  )
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey) return
      // Leader：Ctrl+Space 开关命令面板，面板里单键执行
      if (!event.shiftKey && event.code === "Space") {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!event.repeat) setPaletteOpen((open) => !open)
        return
      }
      // 终端里 Ctrl+Tab 没有语义，可以安全占用
      if (event.key === "Tab") {
        event.preventDefault()
        event.stopImmediatePropagation()
        run(event.shiftKey ? "previous_tab" : "next_tab")
      }
    }
    document.addEventListener("keydown", handleKeyDown, true)
    return () => document.removeEventListener("keydown", handleKeyDown, true)
  }, [run])

  return (
    <>
      <WorkspaceCommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        actions={actions}
      />
      {browserDialog}
    </>
  )
}
