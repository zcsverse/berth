import { expertIdFromThreadName } from "@/lib/agent/berth-group"
import { isVirtualPreviewPath } from "@/lib/files/file-open-target"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"

export const FILE_READER_STATE_KEY = "berth:file-reader-state:v1"

export type PersistedFileReaderTab =
  | {
      kind: "file"
      path: string
      folderId: number | null
      lifetime?: "global" | "project"
      /** 只写在全局文件上；旧数据没有这一项，按手动固定处理。 */
      pinnedByUser?: boolean
      openedInFolderId?: number | null
      shownInFolderIds?: readonly (number | null)[]
      readonly: boolean
    }
  | ({
      kind: "browser"
      id: string
      url: string
      title: string
      folderId: null
    } & PersistedScope)
  | (PersistedPage & { title: string } & PersistedScope)

/** 设为「仅在本项目中显示」的才有；没有就是全局的。 */
interface PersistedScope {
  openedInFolderId?: number | null
}

/** 内容在各自的库里，这里只存重新打开要用的标识；插件权限不存，以插件当前声明为准。 */
type PersistedPage =
  | { kind: "devices"; deviceId: number }
  | { kind: "todo"; todoId: string }
  | { kind: "todo-calendar" }
  | { kind: "thread"; threadName: string }
  | { kind: "expert-chat"; threadName: string; expertId: string }
  | { kind: "expert"; expertId: string }
  | {
      kind: "plugin-page"
      plugin: string
      viewId: string
      page: string
      params: Record<string, string>
      icon: string | null
      description: string | null
    }

export interface PersistedFileReaderState {
  version: 2
  tabs: PersistedFileReaderTab[]
  activeTabId: string | null
  activeTabIdByFolder: Record<string, string>
}

function isFolderId(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value))
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value !== ""

function parsePage(tab: Record<string, unknown>): PersistedPage | null {
  switch (tab.kind) {
    case "devices":
      return typeof tab.deviceId === "number"
        ? { kind: "devices", deviceId: tab.deviceId }
        : null
    case "todo":
      return isText(tab.todoId) ? { kind: "todo", todoId: tab.todoId } : null
    case "todo-calendar":
      return { kind: "todo-calendar" }
    case "thread":
    case "expert-chat": {
      if (!isText(tab.threadName)) return null
      // 旧版本把专家对话也存成 thread
      const expertId = isText(tab.expertId)
        ? tab.expertId
        : expertIdFromThreadName(tab.threadName)
      return expertId
        ? { kind: "expert-chat", threadName: tab.threadName, expertId }
        : { kind: "thread", threadName: tab.threadName }
    }
    case "expert":
      return isText(tab.expertId)
        ? { kind: "expert", expertId: tab.expertId }
        : null
    case "plugin-page":
      return isText(tab.plugin) && isText(tab.viewId) && isText(tab.page)
        ? {
            kind: "plugin-page",
            plugin: tab.plugin,
            viewId: tab.viewId,
            page: tab.page,
            params: Object.fromEntries(
              Object.entries(tab.params ?? {}).filter(
                (entry): entry is [string, string] =>
                  typeof entry[1] === "string"
              )
            ),
            icon: isText(tab.icon) ? tab.icon : null,
            description: isText(tab.description) ? tab.description : null,
          }
        : null
    default:
      return null
  }
}

const parseScope = (tab: Record<string, unknown>): PersistedScope =>
  tab.openedInFolderId !== undefined && isFolderId(tab.openedInFolderId)
    ? { openedInFolderId: tab.openedInFolderId }
    : {}

const serializeScope = (tab: FileWorkspaceTab): PersistedScope =>
  tab.lifetime === "project"
    ? { openedInFolderId: tab.openedInFolderId ?? tab.folderId }
    : {}

function parseTab(value: unknown): PersistedFileReaderTab | null {
  if (!value || typeof value !== "object") return null
  const tab = value as Record<string, unknown>
  const page = parsePage(tab)
  if (page)
    return {
      ...page,
      title: typeof tab.title === "string" ? tab.title : "",
      ...parseScope(tab),
    }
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
      ...(lifetime === "global"
        ? { pinnedByUser: tab.pinnedByUser !== false }
        : {}),
      ...(tab.openedInFolderId !== undefined && isFolderId(tab.openedInFolderId)
        ? { openedInFolderId: tab.openedInFolderId }
        : {}),
      ...(Array.isArray(tab.shownInFolderIds) &&
      tab.shownInFolderIds.every(isFolderId)
        ? { shownInFolderIds: tab.shownInFolderIds }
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
      ...parseScope(tab),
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
            ...(tab.lifetime === "global"
              ? { pinnedByUser: Boolean(tab.pinnedByUser) }
              : {}),
            ...(tab.openedInFolderId !== undefined
              ? { openedInFolderId: tab.openedInFolderId }
              : {}),
            ...(tab.shownInFolderIds
              ? { shownInFolderIds: tab.shownInFolderIds }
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
            ...serializeScope(tab),
          },
        ]
      }
      // 对比视图等解析不出标识，不存
      const page = parsePage(tab as unknown as Record<string, unknown>)
      return page ? [{ ...page, title: tab.title, ...serializeScope(tab) }] : []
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
      tabs: value.tabs
        .flatMap((tab) => {
          const parsed = parseTab(tab)
          return parsed ? [parsed] : []
        })
        // 旧版本每条专家对话一个标签，现在只有一个：留最后打开的
        .filter(
          (tab, index, tabs) =>
            tab.kind !== "expert-chat" ||
            !tabs.slice(index + 1).some((item) => item.kind === "expert-chat")
        ),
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
