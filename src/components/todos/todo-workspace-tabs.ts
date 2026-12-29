"use client"

import {
  buildTodoTabId,
  TODO_CALENDAR_TAB_ID,
  type TodoWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

/** 在中间工作区直接打开（或激活）指定待办的可编辑 Tab。 */
export function openTodoTab(todoId: string, title: string): void {
  const id = buildTodoTabId(todoId)
  const fileStore = useWorkspaceFileStore.getState()
  const existing = fileStore.fileTabs.find((tab) => tab.id === id)
  if (!existing) {
    const next: TodoWorkspaceTab = {
      id,
      folderId: null,
      kind: "todo",
      todoId,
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
    updateTodoTabTitle(todoId, title)
  }
  fileStore.setActiveFileTabId(id)
  useWorkspaceLayoutStore.getState().selectWorkspaceTab({
    kind: "file",
    id,
    type: "todo",
  })
}

/** 在中间工作区打开待办日历，只有一个。 */
export function openTodoCalendarTab(title: string): void {
  const id = TODO_CALENDAR_TAB_ID
  const fileStore = useWorkspaceFileStore.getState()
  fileStore.insertFileTab({
    id,
    folderId: null,
    kind: "todo-calendar",
    lifetime: "global",
    title,
    description: title,
    path: null,
    readonly: true,
    loading: false,
    saveState: "idle",
    saveError: null,
  })
  fileStore.setActiveFileTabId(id)
  useWorkspaceLayoutStore.getState().selectWorkspaceTab({
    kind: "file",
    id,
    type: "todo-calendar",
  })
}

/** 同步更新指定待办 Tab 的标题。 */
export function updateTodoTabTitle(todoId: string, title: string): void {
  const trimmed = title.trim()
  if (!trimmed) return
  const tabId = buildTodoTabId(todoId)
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

/** 关闭单个待办 Tab（例如删除待办后）。 */
export function closeTodoTab(todoId: string): void {
  const tabId = buildTodoTabId(todoId)
  const fileStore = useWorkspaceFileStore.getState()
  if (!fileStore.fileTabs.some((tab) => tab.id === tabId)) return
  const nextTabs = fileStore.fileTabs.filter((tab) => tab.id !== tabId)
  fileStore.setFileTabs(nextTabs)
  if (fileStore.activeFileTabId === tabId) {
    fileStore.setActiveFileTabId(nextTabs[nextTabs.length - 1]?.id ?? null)
  }
}

/** 切域或退网时关闭所有待办 Tab，避免串域残留。 */
export function closeAllTodoTabs(): void {
  const fileStore = useWorkspaceFileStore.getState()
  if (!fileStore.fileTabs.some((tab) => tab.kind === "todo")) return
  const nextTabs = fileStore.fileTabs.filter((tab) => tab.kind !== "todo")
  fileStore.setFileTabs(nextTabs)
  if (
    fileStore.activeFileTabId &&
    !nextTabs.some((tab) => tab.id === fileStore.activeFileTabId)
  ) {
    fileStore.setActiveFileTabId(nextTabs[nextTabs.length - 1]?.id ?? null)
  }
}
