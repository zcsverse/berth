"use client"

import type { FolderWorkspacePane } from "@/lib/workspace/folder-workspace-resume"

const LAST_ACTIVE_CONTEXT_KEY = "berth:last-active-context:v1"

/**
 * 离开时停在哪（只存本机）：所在的项目、当前终端、焦点在阅读区还是辅助面板。
 * 刷新或重启后按它恢复；多个窗口时后写的为准。阅读区看的是哪个标签由 file-reader-state 记。
 */
export interface LastActiveContext {
  /** null = 不在任何项目里 */
  folderId: number | null
  primaryTabId?: string
  pane?: FolderWorkspacePane
}

export function loadLastActiveContext(): LastActiveContext | null {
  if (typeof window === "undefined") return null
  try {
    const raw = localStorage.getItem(LAST_ACTIVE_CONTEXT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object") return null
    const obj = parsed as Record<string, unknown>
    if (obj.folderId !== null && typeof obj.folderId !== "number") return null
    return {
      folderId: obj.folderId,
      ...(typeof obj.primaryTabId === "string"
        ? { primaryTabId: obj.primaryTabId }
        : {}),
      ...(obj.pane === "file" || obj.pane === "conversation"
        ? { pane: obj.pane }
        : {}),
    }
  } catch {
    return null
  }
}

export function saveLastActiveContext(ctx: LastActiveContext): void {
  if (typeof window === "undefined") return
  try {
    localStorage.setItem(LAST_ACTIVE_CONTEXT_KEY, JSON.stringify(ctx))
  } catch {
    /* ignore storage quota/permission failures */
  }
}
