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
  /**
   * Global config (central skills, expert packages) stays visible across
   * projects. Project files follow the owning folder. Omitted = project.
   */
  lifetime?: FileTabLifetime
  /**
   * 文件 tab 在哪个项目打开（null = 无项目）；非全局 tab 只在这里显示，与文件
   * 归属（folderId）无关。缺省时按归属显示（旧数据）。
   */
  openedInFolderId?: number | null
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

/** A persisted Agent transcript rendered as a read-only reader document. */
export interface TranscriptWorkspaceTab extends BaseWorkspaceTab {
  kind: "transcript"
  conversationId: number
  agentType: import("@/lib/types").AgentType
  folderId: number
  path: null
  readonly: true
}

/** 项目任务详情：进度、执行（分工 / 交接 / 派发）与 PRD。 */
export interface TaskWorkspaceTab extends BaseWorkspaceTab {
  kind: "task"
  folderId: number
  taskDirName: string
  path: null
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

/** Hub 共享笔记阅读/编辑面板（全局 Tab，按 noteId 复用；新建时 noteId 为 null）。 */
export interface HubNoteWorkspaceTab extends BaseWorkspaceTab {
  kind: "hub-note"
  noteId: string | null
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

/** 全局 ACP 对话线程面板（全局 Tab，按 threadName 复用，支持多条并行线程）。 */
export interface ThreadWorkspaceTab extends BaseWorkspaceTab {
  kind: "thread"
  threadName: string
  /** 归属的专家 id（专家专属会话时带入，便于空会话期锁定专家与历史过滤）。 */
  expertId?: string | null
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

export const BROWSER_TAB_PREFIX = "browser:"

export function buildHubNoteTabId(noteId: string | null): string {
  return noteId ? `hub-note:${noteId}` : "hub-note:new"
}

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

export function buildTranscriptTabId(conversationId: number): string {
  return `transcript:${conversationId}`
}

export function buildTaskTabId(folderId: number, taskDirName: string): string {
  return `task:${folderId}:${taskDirName}`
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
  | TranscriptWorkspaceTab
  | TaskWorkspaceTab
  | PluginPageWorkspaceTab
  | DevicesWorkspaceTab
  | BrowserWorkspaceTab
  | HubNoteWorkspaceTab
  | TodoWorkspaceTab
  | ThreadWorkspaceTab
  | ExpertWorkspaceTab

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
