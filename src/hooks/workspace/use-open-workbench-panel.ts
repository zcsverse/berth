"use client"

import { useCallback } from "react"
import { showSettingsView } from "@/components/layout/sidebar/views"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { useWorkbenchLayout } from "@/hooks/workspace/use-workbench-layout"
import {
  SETTINGS_GLOBAL_TAB_ID,
  type SettingsPageId,
} from "@/lib/workspace/settings-tab"
import { pageOfPanel, type WorkbenchPanelId } from "@/lib/workbench"

export function useOpenWorkbenchPanel() {
  const { selectPanel } = useWorkbenchLayout()
  const openGlobalTab = useWorkspaceLayoutStore((state) => state.openGlobalTab)

  const openSettingsTab = useCallback(() => {
    openGlobalTab(SETTINGS_GLOBAL_TAB_ID)
    // 设置本来就激活时，侧栏可能已换成别的视图
    showSettingsView()
  }, [openGlobalTab])

  const openWorkbenchPanel = useCallback(
    (panelId: WorkbenchPanelId) => {
      const pageId = pageOfPanel(panelId)
      selectPanel(pageId, panelId)
      if (pageId === "settings") openSettingsTab()
    },
    [openSettingsTab, selectPanel]
  )

  const openSettings = useCallback(
    (page?: SettingsPageId | null) => {
      if (page == null) {
        openSettingsTab()
        return
      }
      openWorkbenchPanel(page)
    },
    [openSettingsTab, openWorkbenchPanel]
  )

  return { openSettings, openWorkbenchPanel }
}
