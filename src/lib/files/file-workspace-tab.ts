import type { FileViewerKind } from "@/lib/files/file-viewer-definition"

export type FileSaveState = "idle" | "saving" | "error"
export type LineEnding = "lf" | "crlf" | "mixed" | "none"

/** How a file tab follows folder switches. */
export type FileTabLifetime = "global" | "project"

export interface BaseWorkspaceTab {
  id: string
  folderId: number | null
  title: string
  description: string | null
  path: string | null
  loading: boolean
  saveState: FileSaveState
  saveError: string | null
  stale?: boolean
  /** 磁盘文件已被外部删除，但因有未保存修改而保留该 Tab（不持久化）。 */
  missingOnDisk?: boolean
  /**
   * Global config (central skills, expert packages) stays visible across
   * projects. Project files follow the owning folder. Omitted = project.
   */
  lifetime?: FileTabLifetime
  /** 用户手动设为「在所有项目中显示」的文件；打开时就是全局的不带。 */
  pinnedByUser?: boolean
  /**
   * tab 在哪个项目打开（null = 无项目）。不属于任何项目的文件、「仅在本项目显示」的页面按它显示；
   * 属于某个项目的文件不看它。
   */
  openedInFolderId?: number | null
  /** 用户在别的项目里点开过：显示在这些项目（null = 无项目），不再按归属。缺省按归属。 */
  shownInFolderIds?: readonly (number | null)[]
}

export interface TextFileWorkspaceTab extends BaseWorkspaceTab {
  kind: "file"
  dataMode: "text"
  previewKind: Extract<
    FileViewerKind,
    "text" | "markdown" | "html" | "notebook"
  >
  path: string
  language: string
  content: string
  gitBaseContent?: string
  savedContent: string
  isDirty: boolean
  etag: string | null
  mtimeMs: number | null
  readonly: boolean
  lineEnding: LineEnding
}

export type ResourcePreviewState =
  | {
      kind: Extract<FileViewerKind, "image">
      revision: number
      /** 只在内存；显示方自建 object URL，不持久化 */
      blob: Blob | null
    }
  | { kind: Extract<FileViewerKind, "office">; revision: number }
  | { kind: Extract<FileViewerKind, "pdf">; revision: number }

export interface ResourceFileWorkspaceTab extends BaseWorkspaceTab {
  kind: "file"
  dataMode: "resource"
  path: string
  preview: ResourcePreviewState
  readonly: true
  /** 可编辑资源阅读器（如 Office）同步上来的未保存标记，不持久化。 */
  isDirty?: boolean
}

export type ImageResourceFileWorkspaceTab = ResourceFileWorkspaceTab & {
  preview: Extract<ResourcePreviewState, { kind: "image" }>
}

export interface DiffWorkspaceTab extends BaseWorkspaceTab {
  kind: "diff"
  language: "diff"
  content: string
  readonly: true
}

export interface RichDiffWorkspaceTab extends BaseWorkspaceTab {
  kind: "rich-diff"
  language: string
  content: string
  originalContent?: string
  modifiedContent?: string
  readonly: true
}

/** 插件第 2 层页面视图（`location: "tab"` + `page`），在阅读区 iframe 里承载。 */
export interface PluginPageWorkspaceTab extends BaseWorkspaceTab {
  kind: "plugin-page"
  plugin: string
  viewId: string
  page: string
  params: Record<string, string>
  permissions: string[]
  icon?: string | null
  path: null
  readonly: true
}

/** 多设备状态总览与单机配置面板（单实例）。 */
export interface DevicesWorkspaceTab extends BaseWorkspaceTab {
  kind: "devices"
  /** 正在看哪台设备（0 为本机），重启后按它恢复。 */
  deviceId: number
  path: null
  readonly: true
}

export const DEVICES_TAB_ID = "devices:overview"

/** 内置通用浏览器 Tab（桌面端原生 CEF Child WebView，手机/远程端反代/iframe）。 */
export interface BrowserWorkspaceTab extends BaseWorkspaceTab {
  kind: "browser"
  url: string
  path: null
  readonly: true
}

/** 个人待办直接编辑面板（全局 Tab，按 todoId 复用）。 */
export interface TodoWorkspaceTab extends BaseWorkspaceTab {
  kind: "todo"
  todoId: string
  path: null
  readonly: true
}

/** 待办日历（单实例）。 */
export interface TodoCalendarWorkspaceTab extends BaseWorkspaceTab {
  kind: "todo-calendar"
  path: null
  readonly: true
}

export const TODO_CALENDAR_TAB_ID = "todo-calendar"

/** 群组对话（全局 Tab，每个群一个，按 threadName 复用）。 */
export interface ThreadWorkspaceTab extends BaseWorkspaceTab {
  kind: "thread"
  threadName: string
  path: null
  readonly: true
}

/** 专家对话：默认在辅助面板，全程只有这一个标签，换专家、换会话都在里面切换。 */
export interface ExpertChatWorkspaceTab extends BaseWorkspaceTab {
  kind: "expert-chat"
  threadName: string
  expertId: string
  path: null
  readonly: true
}

/** 全局专家编辑面板（全局 Tab，按 expertId 复用，无项目时也能直接编辑）。 */
export interface ExpertWorkspaceTab extends BaseWorkspaceTab {
  kind: "expert"
  expertId: string
  path: null
  readonly: true
}

export const EXPERT_CHAT_TAB_ID = "expert-chat"
export const BROWSER_TAB_PREFIX = "browser:"

export function buildTodoTabId(todoId: string): string {
  return `todo:${todoId}`
}

export function buildThreadTabId(threadName: string): string {
  return `thread:${threadName}`
}

export function buildExpertTabId(expertId: string): string {
  return `expert:${expertId}`
}

export interface WorkspaceFileRef {
  rootPath: string
  path: string
}

export function buildPluginPageTabId(
  plugin: string,
  viewId: string,
  params: Record<string, string> = {}
): string {
  const entries = Object.entries(params).sort(([a], [b]) => a.localeCompare(b))
  const query = new URLSearchParams(entries).toString()
  return query
    ? `plugin-page:${plugin}/${viewId}?${query}`
    : `plugin-page:${plugin}/${viewId}`
}

export type FileWorkspaceTab =
  | TextFileWorkspaceTab
  | ResourceFileWorkspaceTab
  | DiffWorkspaceTab
  | RichDiffWorkspaceTab
  | PluginPageWorkspaceTab
  | DevicesWorkspaceTab
  | BrowserWorkspaceTab
  | TodoWorkspaceTab
  | TodoCalendarWorkspaceTab
  | ThreadWorkspaceTab
  | ExpertChatWorkspaceTab
  | ExpertWorkspaceTab

/** 打开时就是全局的（网页、待办…），不是用户手动固定的。 */
export function isBornGlobalTab(
  tab: Pick<BaseWorkspaceTab, "lifetime" | "pinnedByUser">
): boolean {
  return tab.lifetime === "global" && !tab.pinnedByUser
}

export function isTextFileTab(
  tab: FileWorkspaceTab
): tab is TextFileWorkspaceTab {
  return tab.kind === "file" && tab.dataMode === "text"
}

export function isResourceFileTab(
  tab: FileWorkspaceTab
): tab is ResourceFileWorkspaceTab {
  return tab.kind === "file" && tab.dataMode === "resource"
}

export function isImageResourceFileTab(
  tab: FileWorkspaceTab
): tab is ImageResourceFileWorkspaceTab {
  return isResourceFileTab(tab) && tab.preview.kind === "image"
}
