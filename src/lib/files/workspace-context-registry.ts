import { findOwningFolder } from "@/lib/files/file-open-target"
import {
  buildHubNoteTabId,
  buildTranscriptTabId,
  type FileWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import type { DocumentContextDocument } from "@/stores/document-context-store"

/**
 * 阅读区 Tab 的文档上下文策略：
 * - `disk-file`：磁盘文件（文本编辑器 / 资源查看器），干净文本与未抽取资源由宿主按路径读源文件；
 * - `live-provider`：实时视图（Diff、浏览器、共享笔记、会话记录、任务、待办、线程、专家、插件页），
 *   宿主登记稳定身份与兜底元数据，具体查看器可按同 `id` 补充正文快照且不会被宿主兜底擦除；
 * - `non-document`：纯交互面板（如设备总览），显式声明无文档正文。
 */
export type WorkspaceTabContextStrategy =
  | "disk-file"
  | "live-provider"
  | "non-document"

export interface ResolvedWorkspaceTabContext {
  strategy: WorkspaceTabContextStrategy
  document: DocumentContextDocument
}

export interface ResolveWorkspaceTabContextOptions {
  allFolders?: ReadonlyArray<{ id: number; path: string }>
  contentSourceKind?: string | null
}

function assertNever(value: never): never {
  throw new Error(`未处理的 FileWorkspaceTab 变体: ${JSON.stringify(value)}`)
}

/**
 * 计算 Tab 在 `document-context-store` 中的唯一稳定文档 ID。
 * 宿主兜底登记、子查看器正文上报与 `WorkspaceCurrentSelection` 校验共用此规则。
 */
export function workspaceTabContextDocumentId(tab: FileWorkspaceTab): string {
  switch (tab.kind) {
    case "file":
      return `file:${tab.path}`
    case "diff":
    case "rich-diff":
      return `diff:${tab.id}`
    case "hub-note":
      return buildHubNoteTabId(tab.noteId)
    case "transcript":
      return buildTranscriptTabId(tab.conversationId)
    case "browser":
    case "task":
    case "todo":
    case "thread":
    case "expert":
    case "plugin-page":
    case "devices":
      return tab.id
    default:
      return assertNever(tab)
  }
}

/**
 * 按 `FileWorkspaceTab["kind"]` 强制穷举解析阅读区当前 Tab 的文档上下文。
 *
 * 注意：对于由子查看器异步补齐正文的 `live-provider`（如 `browser`、`hub-note`、`transcript` 等），
 * 宿主兜底故意不填 `mime` 和 `revision`（保持 `undefined`），以配合 `document-context-store`
 * 的 `mergeDocument` 规则：同 `id` 且 `content: null` 时保留子组件已登记的正文、MIME 与版本号。
 */
export function resolveWorkspaceTabContext(
  tab: FileWorkspaceTab,
  options: ResolveWorkspaceTabContextOptions = {}
): ResolvedWorkspaceTabContext {
  const { allFolders = [], contentSourceKind = null } = options

  switch (tab.kind) {
    case "file": {
      const owningFolder = findOwningFolder(tab.path, allFolders)
      const displayPath = owningFolder?.relPath ?? tab.path

      switch (tab.dataMode) {
        case "text":
          return {
            strategy: "disk-file",
            document: {
              id: workspaceTabContextDocumentId(tab),
              kind: contentSourceKind ?? tab.previewKind,
              title: tab.title,
              path: tab.path,
              displayPath,
              mime: null,
              content: tab.isDirty ? tab.content : null,
              revision: tab.isDirty
                ? "dirty"
                : tab.mtimeMs === null
                  ? null
                  : String(tab.mtimeMs),
            },
          }
        case "resource":
          return {
            strategy: "disk-file",
            document: {
              id: workspaceTabContextDocumentId(tab),
              kind: tab.preview.kind,
              title: tab.title,
              path: tab.path,
              displayPath,
              mime: null,
              content: null,
              revision: String(tab.preview.revision),
            },
          }
        default:
          return assertNever(tab)
      }
    }

    case "diff":
    case "rich-diff": {
      const content =
        tab.kind === "diff"
          ? tab.content
          : [
              "=== Original ===",
              tab.originalContent ?? "",
              "",
              "=== Modified ===",
              tab.modifiedContent ?? tab.content,
            ].join("\n")
      return {
        strategy: "live-provider",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: tab.kind,
          title: tab.title,
          path: tab.path,
          displayPath: tab.path,
          mime: "text/plain",
          content,
          revision: null,
        },
      }
    }

    case "browser":
      return {
        strategy: "live-provider",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: "browser",
          title: tab.title,
          path: null,
          url: tab.url,
          content: null,
        },
      }

    case "hub-note":
      return {
        strategy: "live-provider",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: "hub-note",
          title: tab.title,
          path: null,
          url: null,
          content: null,
        },
      }

    case "transcript":
      return {
        strategy: "live-provider",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: "transcript",
          title: tab.title,
          path: null,
          url: null,
          content: null,
        },
      }

    case "task":
      return {
        strategy: "live-provider",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: "task",
          title: tab.title,
          path: null,
          url: null,
          content: null,
        },
      }

    case "todo":
      return {
        strategy: "live-provider",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: "todo",
          title: tab.title,
          path: null,
          url: null,
          content: null,
        },
      }

    case "thread":
      return {
        strategy: "live-provider",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: "thread",
          title: tab.title,
          path: null,
          url: null,
          content: null,
        },
      }

    case "expert":
      return {
        strategy: "live-provider",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: "expert",
          title: tab.title,
          path: null,
          url: null,
          content: null,
        },
      }

    case "plugin-page":
      return {
        strategy: "live-provider",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: "plugin-page",
          title: tab.title,
          path: null,
          url: null,
          content: null,
        },
      }

    case "devices":
      return {
        strategy: "non-document",
        document: {
          id: workspaceTabContextDocumentId(tab),
          kind: "non-document",
          title: tab.title,
          path: null,
          url: null,
          mime: null,
          content: null,
          revision: null,
        },
      }

    default:
      return assertNever(tab)
  }
}
