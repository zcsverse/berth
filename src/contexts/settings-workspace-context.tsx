"use client"

import { useCallback, useMemo } from "react"
import {
  SETTINGS_GLOBAL_TAB_ID,
  type SettingsPageId,
} from "@/lib/workspace/settings-tab"
import { useWorkspaceLayoutProjection } from "@/hooks/workspace/use-workspace-layout"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { useOpenWorkbenchPanel } from "@/hooks/workspace/use-open-workbench-panel"
import { useAppUiStore } from "@/stores/app-ui-store"
import { showProjectHome } from "@/lib/workspace/project-home"

/** 「空间」首页盖在设置上时 `projectHomeOver` 的值（与 `workspaceTabKey` 同格式）。 */
const SETTINGS_TAB_KEY = `global:${SETTINGS_GLOBAL_TAB_ID}`

export interface SettingsWorkspaceContextValue {
  isOpen: boolean
  isActive: boolean
  openSettings: (page?: SettingsPageId | null) => void
  closeSettings: () => void
  /** 切走但不关闭：回到进设置前的 tab，没有就显示「空间」首页；设置 tab 留在 tab 栏。 */
  leaveSettings: () => void
  selectSettings: () => void
}

export function useSettingsWorkspace(): SettingsWorkspaceContextValue {
  const { isOpen, isActive: selected } = useWorkspaceLayoutProjection(
    ({ activeTabByPane, globalTabs }) => ({
      isOpen: globalTabs.some((tab) => tab.id === SETTINGS_GLOBAL_TAB_ID),
      isActive:
        (activeTabByPane.files?.kind === "global" &&
          activeTabByPane.files.id === SETTINGS_GLOBAL_TAB_ID) ||
        (activeTabByPane.conversation?.kind === "global" &&
          activeTabByPane.conversation.id === SETTINGS_GLOBAL_TAB_ID),
    })
  )
  const homeOver = useAppUiStore(
    (state) => state.projectHomeOver === SETTINGS_TAB_KEY
  )
  const isActive = selected && !homeOver
  const closeGlobalTab = useWorkspaceLayoutStore(
    (state) => state.closeGlobalTab
  )
  const selectWorkspaceTab = useWorkspaceLayoutStore(
    (state) => state.selectWorkspaceTab
  )
  const { openSettings } = useOpenWorkbenchPanel()

  const closeSettings = useCallback(() => {
    closeGlobalTab(SETTINGS_GLOBAL_TAB_ID)
  }, [closeGlobalTab])

  const leaveSettings = useCallback(() => {
    const layout = useWorkspaceLayoutStore.getState()
    if (layout.activeWorkspaceTab?.kind !== "global") return
    if (layout.globalTabReturn)
      layout.selectWorkspaceTab(layout.globalTabReturn)
    // 回不去（之前的 tab 已关）：让「空间」首页盖在设置上
    if (
      useWorkspaceLayoutStore.getState().activeWorkspaceTab?.kind === "global"
    )
      showProjectHome()
  }, [])

  const selectSettings = useCallback(() => {
    if (!isOpen) return
    selectWorkspaceTab({
      kind: "global",
      id: SETTINGS_GLOBAL_TAB_ID,
    })
  }, [isOpen, selectWorkspaceTab])

  return useMemo<SettingsWorkspaceContextValue>(
    () => ({
      isOpen,
      isActive,
      openSettings,
      closeSettings,
      leaveSettings,
      selectSettings,
    }),
    [
      closeSettings,
      isActive,
      isOpen,
      leaveSettings,
      openSettings,
      selectSettings,
    ]
  )
}
