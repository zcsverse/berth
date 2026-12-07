import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"

/** 工作区支持的本地文件阅读 Surface。 */
export type FileViewerKind =
  | "text"
  | "markdown"
  | "html"
  | "notebook"
  | "plugin"
  | "image"
  | "office"
  | "pdf"

export type FileViewerDataMode = "text" | "resource"
export type FileViewerReloadPolicy =
  | "text-buffer"
  | "workspace-resource"
  | "self-managed"

/**
 * 外壳放在 tab 栏右侧的通用操作，按声明出现；阅读器自己的控件不在这里声明，
 * 由阅读器用 FileViewerToolbar / FileTabButton 自己放（见 file-viewer-runtime.tsx）。
 */
export interface FileViewerCapabilities {
  /** 文本缩放（「⋯」菜单），只对文本 buffer 生效 */
  readonly zoom?: boolean
  /** 自动换行（「⋯」菜单） */
  readonly wordWrap?: boolean
  /** 源码 / 渲染预览切换 */
  readonly sourcePreview?: boolean
  /** 用系统默认应用打开（「⋯」菜单，仅本机桌面端） */
  readonly openExternal?: boolean
}

/** 单个本地文件阅读器的静态事实，不包含序列化或运行时状态。 */
export interface FileViewerDefinition {
  readonly kind: FileViewerKind
  readonly dataMode: FileViewerDataMode
  readonly reloadPolicy: FileViewerReloadPolicy
  readonly capabilities: FileViewerCapabilities
}

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "bmp",
  "ico",
])
// Berth 的文档格式目录：这些后缀交给文件工具插件（预览 / 抽取）。插件只在其中
// 提供实现，不能扩展它；与 berth-tool-core `file_tools::DOCUMENT_FORMATS` 同步（测试比对）。
export const OFFICE_EXTENSIONS = new Set(["docx", "xlsx", "pptx"])

/**
 * Office 套件打开文档时放在旁边的锁文件（`~$x.docx`、WPS 的 `.~x.docx`）带着
 * 文档后缀却不是文档，不能交给预览插件。与后端 `is_ignored_workspace_file_name` 同步。
 */
export function isOfficeLockFileName(base: string): boolean {
  return base.startsWith("~$") || base.startsWith(".~")
}

/**
 * 此表不得依赖 React 或运行时状态，是文件加载与工作区工具栏共同消费的
 * 唯一静态契约。
 */
export const FILE_VIEWER_DEFINITIONS: Readonly<
  Record<FileViewerKind, FileViewerDefinition>
> = {
  text: {
    kind: "text",
    dataMode: "text",
    reloadPolicy: "text-buffer",
    capabilities: { zoom: true, wordWrap: true },
  },
  markdown: {
    kind: "markdown",
    dataMode: "text",
    reloadPolicy: "text-buffer",
    capabilities: { zoom: true, wordWrap: true },
  },
  html: {
    kind: "html",
    dataMode: "text",
    reloadPolicy: "text-buffer",
    capabilities: {
      zoom: true,
      wordWrap: true,
      sourcePreview: true,
      openExternal: true,
    },
  },
  // 内置手写笔记本（.note.md）：内容仍是文本 buffer，保存链路同文本
  notebook: {
    kind: "notebook",
    dataMode: "text",
    reloadPolicy: "text-buffer",
    capabilities: {},
  },
  // 插件编辑器（§4.2）：内容仍是文本 buffer，保存链路同文本；工具栏由插件页面自己画
  plugin: {
    kind: "plugin",
    dataMode: "text",
    reloadPolicy: "text-buffer",
    capabilities: {},
  },
  image: {
    kind: "image",
    dataMode: "resource",
    reloadPolicy: "workspace-resource",
    capabilities: {},
  },
  office: {
    kind: "office",
    dataMode: "resource",
    reloadPolicy: "self-managed",
    capabilities: { openExternal: true },
  },
  pdf: {
    kind: "pdf",
    dataMode: "resource",
    reloadPolicy: "workspace-resource",
    capabilities: { openExternal: true },
  },
}

/**
 * 不导入组件、不读取运行时状态，仅根据路径分类。`editorSuffixes` 是启用插件编辑器的后缀
 * （小写，`usePluginViewsStore` 的 `editorSuffixes`），由调用方传入；命中即交给插件。
 */
export function fileViewerKindFromPath(
  path: string,
  editorSuffixes: readonly string[] = []
): FileViewerKind {
  const lower = path.toLowerCase()
  if (editorSuffixes.some((suffix) => lower.endsWith(suffix))) return "plugin"
  if (lower.endsWith(".note.md")) return "notebook"

  const base = path.split(/[\\/]/).pop() ?? path
  const ext = base.split(".").pop()?.toLowerCase() ?? ""
  if (IMAGE_EXTENSIONS.has(ext)) return "image"
  if (OFFICE_EXTENSIONS.has(ext) && !isOfficeLockFileName(base)) return "office"
  if (ext === "pdf") return "pdf"
  if (ext === "html" || ext === "htm") return "html"
  if (ext === "md" || ext === "markdown") return "markdown"
  return "text"
}

export function fileViewerDefinitionForKind(
  kind: FileViewerKind
): FileViewerDefinition {
  return FILE_VIEWER_DEFINITIONS[kind]
}

export function fileViewerDefinitionFromPath(
  path: string,
  editorSuffixes: readonly string[] = []
): FileViewerDefinition {
  return fileViewerDefinitionForKind(
    fileViewerKindFromPath(path, editorSuffixes)
  )
}

/** Resolve a persisted/runtime tab to the same seven-kind local contract. */
export function fileViewerKindFromTab(
  tab: FileWorkspaceTab,
  editorSuffixes: readonly string[] = []
): FileViewerKind | null {
  if (tab.kind !== "file") return null
  if (tab.dataMode === "resource") return tab.preview.kind

  // 路径分类兼容旧的/手工构造的文本 Tab；对于虚拟或无扩展名文档，
  // 持久化的 previewKind 作为后备结果。
  const pathKind = fileViewerKindFromPath(tab.path, editorSuffixes)
  if (pathKind !== "text") return pathKind
  // 旧版持久化的 tab 可能带已删除的 kind（2026-10-31 前的 `excalidraw`），按文本打开
  return tab.previewKind in FILE_VIEWER_DEFINITIONS ? tab.previewKind : "text"
}

export function fileViewerDefinitionFromTab(
  tab: FileWorkspaceTab,
  editorSuffixes: readonly string[] = []
): FileViewerDefinition | null {
  const kind = fileViewerKindFromTab(tab, editorSuffixes)
  return kind ? fileViewerDefinitionForKind(kind) : null
}
