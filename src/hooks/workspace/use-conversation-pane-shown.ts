"use client"

import { useAppUiStore } from "@/stores/app-ui-store"

/** 辅助面板里的终端组（`conversation` pane）此刻是否看得见：渲染与「当前选中」共用这一个判断。 */
export function useConversationPaneShown(): boolean {
  return useAppUiStore((state) => state.auxPanelOpen)
}

/** 同一判断的即时读取，给事件处理用。 */
export function isConversationPaneShown(): boolean {
  return useAppUiStore.getState().auxPanelOpen
}
