import { isVirtualPreviewPath } from "@/lib/files/file-open-target"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"

export const FILE_READER_STATE_KEY = "berth:file-reader-state:v1"

export type PersistedFileReaderTab =
  | {
      kind: "file"
      path: string
      folderId: number | null
      lifetime?: "global" | "project"
      openedInFolderId?: number | null
      readonly: boolean
    }
  | { kind: "browser"; id: string; url: string; title: string; folderId: null }

export interface PersistedFileReaderState {
  version: 2
  tabs: PersistedFileReaderTab[]
  activeTabId: string | null
  activeTabIdByFolder: Record<string, string>
}

function isFolderId(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value))
}

function parseTab(value: unknown): PersistedFileReaderTab | null {
  if (!value || typeof value !== "object") return null
  const tab = value as Record<string, unknown>
  if (!isFolderId(tab.folderId)) return null

  if (tab.kind === "file" && typeof tab.path === "string") {
    if (!tab.path || isVirtualPreviewPath(tab.path)) return null
    const lifetime =
      tab.lifetime === "global" || tab.lifetime === "project"
        ? tab.lifetime
        : undefined
    return {
      kind: "file",
      path: tab.path,
      folderId: tab.folderId,
      ...(lifetime ? { lifetime } : {}),
      ...(tab.openedInFolderId !== undefined && isFolderId(tab.openedInFolderId)
        ? { openedInFolderId: tab.openedInFolderId }
        : {}),
      readonly: tab.readonly === true,
    }
  }

  if (
    tab.kind === "browser" &&
    typeof tab.id === "string" &&
    typeof tab.url === "string" &&
    typeof tab.title === "string"
  ) {
    return {
      kind: "browser",
      id: tab.id,
      url: tab.url,
      title: tab.title,
      folderId: null,
    }
  }

  // 历史 localStorage 里可能残留已删除模块的 tab（web reader、会话正文 transcript、项目任务 task）；
  // parseTab 对未知 kind 返回 null,由调用侧 flatMap 静默丢弃。

  return null
}

export function serializeFileReaderState(
  tabs: readonly FileWorkspaceTab[],
  activeTabId: string | null,
  activeTabIdByFolder: Readonly<Record<string, string>> = {}
): PersistedFileReaderState {
  return {
    version: 2,
    tabs: tabs.flatMap((tab): PersistedFileReaderTab[] => {
      if (tab.kind === "file" && !isVirtualPreviewPath(tab.path)) {
        return [
          {
            kind: "file",
            path: tab.path,
            folderId: tab.folderId,
            ...(tab.lifetime ? { lifetime: tab.lifetime } : {}),
            ...(tab.openedInFolderId !== undefined
              ? { openedInFolderId: tab.openedInFolderId }
              : {}),
            readonly: tab.dataMode === "resource" || tab.readonly,
          },
        ]
      }
      if (tab.kind === "browser") {
        return [
          {
            kind: "browser",
            id: tab.id,
            url: tab.url,
            title: tab.title,
            folderId: null,
          },
        ]
      }
      return []
    }),
    activeTabId,
    activeTabIdByFolder: { ...activeTabIdByFolder },
  }
}

export function parseFileReaderState(
  raw: string | null
): PersistedFileReaderState {
  if (!raw)
    return {
      version: 2,
      tabs: [],
      activeTabId: null,
      activeTabIdByFolder: {},
    }
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    if (
      (value.version !== 1 && value.version !== 2) ||
      !Array.isArray(value.tabs)
    ) {
      return {
        version: 2,
        tabs: [],
        activeTabId: null,
        activeTabIdByFolder: {},
      }
    }
    const activeTabIdByFolder: Record<string, string> = {}
    if (
      value.version === 2 &&
      value.activeTabIdByFolder &&
      typeof value.activeTabIdByFolder === "object"
    ) {
      for (const [folderId, tabId] of Object.entries(
        value.activeTabIdByFolder as Record<string, unknown>
      )) {
        if (/^-?\d+$/.test(folderId) && typeof tabId === "string") {
          activeTabIdByFolder[folderId] = tabId
        }
      }
    }
    return {
      version: 2,
      tabs: value.tabs.flatMap((tab) => {
        const parsed = parseTab(tab)
        return parsed ? [parsed] : []
      }),
      activeTabId:
        typeof value.activeTabId === "string" ? value.activeTabId : null,
      activeTabIdByFolder,
    }
  } catch {
    return {
      version: 2,
      tabs: [],
      activeTabId: null,
      activeTabIdByFolder: {},
    }
  }
}
