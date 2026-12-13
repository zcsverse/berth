"use client"

import {
  buildHubNoteTabId,
  buildHubTaskTabId,
  type HubNoteWorkspaceTab,
  type HubTaskWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

/** 在主阅读区打开（或激活）Hub 共享笔记 Tab；noteId 为 null 表示新建。 */
export function openHubNoteTab(noteId: string | null, title: string): void {
  const id = buildHubNoteTabId(noteId)
  const fileStore = useWorkspaceFileStore.getState()
  const existing = fileStore.fileTabs.find((tab) => tab.id === id)
  if (!existing) {
    const next: HubNoteWorkspaceTab = {
      id,
      folderId: null,
      kind: "hub-note",
      noteId,
      lifetime: "global",
      title,
      description: title,
      path: null,
      readonly: true,
      loading: false,
      saveState: "idle",
      saveError: null,
    }
    fileStore.insertFileTab(next)
  } else if (existing.title !== title && title.trim()) {
    updateHubWorkspaceTabTitle(id, title)
  }
  fileStore.setActiveFileTabId(id)
  useAppUiStore.setState({ projectHomeOver: null })
  useWorkspaceLayoutStore.getState().selectWorkspaceTab({
    kind: "file",
    id,
    type: "hub-note",
  })
}

/** 在主阅读区打开（或激活）Hub 共享全局任务 Tab；taskId 为 null 表示新建。 */
export function openHubTaskTab(taskId: string | null, title: string): void {
  const id = buildHubTaskTabId(taskId)
  const fileStore = useWorkspaceFileStore.getState()
  const existing = fileStore.fileTabs.find((tab) => tab.id === id)
  if (!existing) {
    const next: HubTaskWorkspaceTab = {
      id,
      folderId: null,
      kind: "hub-task",
      taskId,
      lifetime: "global",
      title,
      description: title,
      path: null,
      readonly: true,
      loading: false,
      saveState: "idle",
      saveError: null,
    }
    fileStore.insertFileTab(next)
  } else if (existing.title !== title && title.trim()) {
    updateHubWorkspaceTabTitle(id, title)
  }
  fileStore.setActiveFileTabId(id)
  useAppUiStore.setState({ projectHomeOver: null })
  useWorkspaceLayoutStore.getState().selectWorkspaceTab({
    kind: "file",
    id,
    type: "hub-task",
  })
}

/** 更新指定 Hub Tab 的显示标题。 */
export function updateHubWorkspaceTabTitle(tabId: string, title: string): void {
  const trimmed = title.trim()
  if (!trimmed) return
  useWorkspaceFileStore
    .getState()
    .setFileTabs((tabs) =>
      tabs.map((tab) =>
        tab.id === tabId && tab.title !== trimmed
          ? { ...tab, title: trimmed, description: trimmed }
          : tab
      )
    )
}

/** 关闭单个 Hub Tab（例如删除条目或新建保存切换后关闭临时新建 Tab）。 */
export function closeHubWorkspaceTab(tabId: string): void {
  const fileStore = useWorkspaceFileStore.getState()
  if (!fileStore.fileTabs.some((tab) => tab.id === tabId)) return
  const nextTabs = fileStore.fileTabs.filter((tab) => tab.id !== tabId)
  fileStore.setFileTabs(nextTabs)
  if (fileStore.activeFileTabId === tabId) {
    fileStore.setActiveFileTabId(nextTabs[nextTabs.length - 1]?.id ?? null)
  }
}

/** R17：切域 / 同地址换凭据 / 退网 / 撤权时，立即关闭所有已打开的 Hub 共享笔记与任务 Tab，防止串域残留。 */
export function closeAllHubWorkspaceTabs(): void {
  const fileStore = useWorkspaceFileStore.getState()
  const hasHubTab = fileStore.fileTabs.some(
    (tab) => tab.kind === "hub-note" || tab.kind === "hub-task"
  )
  if (!hasHubTab) return
  const nextTabs = fileStore.fileTabs.filter(
    (tab) => tab.kind !== "hub-note" && tab.kind !== "hub-task"
  )
  fileStore.setFileTabs(nextTabs)
  if (
    fileStore.activeFileTabId &&
    !nextTabs.some((tab) => tab.id === fileStore.activeFileTabId)
  ) {
    fileStore.setActiveFileTabId(nextTabs[nextTabs.length - 1]?.id ?? null)
  }
}
