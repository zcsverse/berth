"use client"

import {
  buildExpertTabId,
  buildThreadTabId,
  type ExpertWorkspaceTab,
  type ThreadWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

/** 生成某位专家专属的新会话键（便于前端在首条消息发出前即识别会话归属）。 */
export function buildExpertThreadName(expertId: string): string {
  const shortId =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Date.now().toString(36)
  return `expert-${expertId}-${shortId}`
}

/** 从线程键前缀解析归属专家 id（若非 `expert-<id>-<short>` 格式则返回 null）。 */
export function expertIdFromThreadName(threadName: string): string | null {
  if (!threadName.startsWith("expert-")) return null
  const rest = threadName.slice("expert-".length)
  const lastDash = rest.lastIndexOf("-")
  if (lastDash <= 0) return null
  return rest.slice(0, lastDash) || null
}

/** 在中间工作区打开（或激活）一条全局对话线程 Tab。 */
export function openThreadTab(
  threadName: string,
  title?: string | null,
  expertId?: string | null
): void {
  const id = buildThreadTabId(threadName)
  const displayTitle = title?.trim() || threadName
  const resolvedExpertId = expertId ?? expertIdFromThreadName(threadName)
  const fileStore = useWorkspaceFileStore.getState()
  const existing = fileStore.fileTabs.find((tab) => tab.id === id)
  if (!existing) {
    const next: ThreadWorkspaceTab = {
      id,
      folderId: null,
      kind: "thread",
      threadName,
      expertId: resolvedExpertId,
      lifetime: "global",
      title: displayTitle,
      description: displayTitle,
      path: null,
      readonly: true,
      loading: false,
      saveState: "idle",
      saveError: null,
    }
    fileStore.insertFileTab(next)
  } else if (existing.title !== displayTitle && displayTitle) {
    updateThreadTabTitle(threadName, displayTitle)
  }
  fileStore.setActiveFileTabId(id)
  useAppUiStore.setState({ projectHomeOver: null })
  useWorkspaceLayoutStore.getState().selectWorkspaceTab({
    kind: "file",
    id,
    type: "thread",
  })
}

/** 同步更新指定全局线程 Tab 的标题。 */
export function updateThreadTabTitle(threadName: string, title: string): void {
  const trimmed = title.trim()
  if (!trimmed) return
  const tabId = buildThreadTabId(threadName)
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

/** 关闭单个全局线程 Tab（例如删除线程后）。 */
export function closeThreadTab(threadName: string): void {
  const tabId = buildThreadTabId(threadName)
  const fileStore = useWorkspaceFileStore.getState()
  if (!fileStore.fileTabs.some((tab) => tab.id === tabId)) return
  const nextTabs = fileStore.fileTabs.filter((tab) => tab.id !== tabId)
  fileStore.setFileTabs(nextTabs)
  if (fileStore.activeFileTabId === tabId) {
    fileStore.setActiveFileTabId(nextTabs[nextTabs.length - 1]?.id ?? null)
  }
}

/** 在中间工作区打开（或激活）全局专家编辑 Tab（无项目时也能直接配置专家）。 */
export function openExpertTab(expertId: string, title?: string | null): void {
  const id = buildExpertTabId(expertId)
  const displayTitle = title?.trim() || expertId
  const fileStore = useWorkspaceFileStore.getState()
  const existing = fileStore.fileTabs.find((tab) => tab.id === id)
  if (!existing) {
    const next: ExpertWorkspaceTab = {
      id,
      folderId: null,
      kind: "expert",
      expertId,
      lifetime: "global",
      title: displayTitle,
      description: displayTitle,
      path: null,
      readonly: true,
      loading: false,
      saveState: "idle",
      saveError: null,
    }
    fileStore.insertFileTab(next)
  } else if (existing.title !== displayTitle && displayTitle) {
    useWorkspaceFileStore
      .getState()
      .setFileTabs((tabs) =>
        tabs.map((tab) =>
          tab.id === id && tab.title !== displayTitle
            ? { ...tab, title: displayTitle, description: displayTitle }
            : tab
        )
      )
  }
  fileStore.setActiveFileTabId(id)
  useAppUiStore.setState({ projectHomeOver: null })
  useWorkspaceLayoutStore.getState().selectWorkspaceTab({
    kind: "file",
    id,
    type: "expert",
  })
}

/** 关闭单个全局专家编辑 Tab（例如删除专家后）。 */
export function closeExpertTab(expertId: string): void {
  const tabId = buildExpertTabId(expertId)
  const fileStore = useWorkspaceFileStore.getState()
  if (!fileStore.fileTabs.some((tab) => tab.id === tabId)) return
  const nextTabs = fileStore.fileTabs.filter((tab) => tab.id !== tabId)
  fileStore.setFileTabs(nextTabs)
  if (fileStore.activeFileTabId === tabId) {
    fileStore.setActiveFileTabId(nextTabs[nextTabs.length - 1]?.id ?? null)
  }
}
