"use client"

import {
  lazy,
  Suspense,
  useCallback,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { useLocale } from "next-intl"
import { toast } from "@/lib/notify"
import type { FileViewerKind } from "@/lib/files/file-viewer-definition"
import {
  isImageResourceFileTab,
  isResourceFileTab,
  isTextFileTab,
  type FileWorkspaceTab,
  type TextFileWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import { findOwningFolder, splitAbsPath } from "@/lib/files/file-open-target"
import { editorForPath, usePluginViewsStore } from "@/lib/plugins/plugin-views"
import type { PageHost } from "@/lib/plugins/plugin-page"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { PluginPageFrame } from "@/components/plugins/plugin-page-frame"
import { AgentRunStrip, useRunAgent } from "@/components/plugins/agent-run"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { ImagePreview } from "@/components/files/formats/image/image-preview"
import { PreviewSelectionLayer } from "@/components/content-reference/preview-selection-layer"
import { PdfFileViewer } from "./pdf/pdf-file-viewer"
import { useFileReveal } from "./shared/use-file-reveal"
import { useFileTabSave } from "./shared/use-file-tab-save"
import { viewerFallback, ViewerLoading } from "./shared/viewer-states"

// 文本 / Markdown / HTML 都要 CodeMirror（约 100KB gz），打开文件时才加载，不进首屏。
const LazyTextFileViewer = lazy(() =>
  import("./text/text-file-viewer").then((m) => ({ default: m.TextFileViewer }))
)
const LazyNotebookFileViewer = lazy(() =>
  import("./notebook/notebook-file-viewer").then((m) => ({
    default: m.NotebookFileViewer,
  }))
)
const LazyOfficeDocumentViewer = lazy(() =>
  import("@/components/files/formats/office/office-document-viewer").then(
    (m) => ({
      default: m.OfficeDocumentViewer,
    })
  )
)

/** 每个 Viewer 收到的统一输入。 */
export interface FileViewerProps {
  tab: FileWorkspaceTab
  visible: boolean
  active: boolean
}

function ImageFileViewer({ tab, visible }: FileViewerProps) {
  useFileReveal({ tab, visible, textBuffer: false, revealLine: null })
  if (!isImageResourceFileTab(tab)) return null
  return <ImagePreview key={tab.id} tab={tab} visible={visible} />
}

function OfficeFileViewer({ tab, visible, active }: FileViewerProps) {
  useFileReveal({ tab, visible, textBuffer: false, revealLine: null })
  const { handleFileTabMissing, setResourceTabDirty } =
    useWorkspaceRuntimeActions()
  const handleMissing = useCallback(() => {
    handleFileTabMissing(tab.id)
  }, [handleFileTabMissing, tab.id])
  const handleDirtyChange = useCallback(
    (isDirty: boolean) => {
      setResourceTabDirty(tab.id, isDirty)
    },
    [setResourceTabDirty, tab.id]
  )
  if (!isResourceFileTab(tab)) return null
  const io = splitAbsPath(tab.path)
  return (
    <PreviewSelectionLayer
      className="h-full min-h-0 w-full"
      absolutePath={tab.path}
      fileName={tab.title}
      documentKind="office"
    >
      <Suspense fallback={viewerFallback}>
        <LazyOfficeDocumentViewer
          key={tab.id}
          rootPath={io?.rootPath ?? null}
          relPath={io?.ioPath ?? null}
          absolutePath={tab.path}
          title={tab.title}
          visible={visible}
          active={active}
          onFileMissing={handleMissing}
          onDirtyChange={handleDirtyChange}
        />
      </Suspense>
    </PreviewSelectionLayer>
  )
}

function PluginEditorViewer({ tab, visible, active }: FileViewerProps) {
  useFileReveal({ tab, visible, textBuffer: true, revealLine: null })
  if (!isTextFileTab(tab)) return null
  return <PluginEditorTextViewer tab={tab} visible={visible} active={active} />
}

/**
 * 插件编辑器（§4.2）：页面只收发内容，读写 / 自动保存 / Ctrl+S / 外部修改走文本 tab 的链路。
 * `files.*` 的根是文件所在项目，不在项目里时是文件所在目录。
 */
function PluginEditorTextViewer({
  tab,
  visible,
  active,
}: FileViewerProps & { tab: TextFileWorkspaceTab }) {
  const { updateFileTabContent, openFilePreview } = useWorkspaceRuntimeActions()
  // 插件交来的已是成段改动（如 notes 每笔一交），宿主等得短些，写完就刷新也来得及落盘
  useFileTabSave(tab, { active, autoSaveDelayMs: 800 })
  const { send: sendToAgent } = useSendToAgent()
  const editors = usePluginViewsStore((state) => state.editors)
  const editor = editorForPath(editors, tab.path)
  const allFolders = useAppWorkspaceStore((state) => state.allFolders)
  const locale = useLocale()
  const { root, project, folderId } = useMemo(() => {
    const folder = findOwningFolder(tab.path, allFolders)
    const owner = folder
      ? allFolders.find((item) => item.id === folder.folderId)
      : undefined
    return {
      root: folder?.rootPath ?? splitAbsPath(tab.path)?.rootPath ?? null,
      project: owner
        ? { id: String(owner.id), name: owner.name, root: owner.path }
        : null,
      folderId: owner?.id ?? null,
    }
  }, [allFolders, tab.path])
  const runAgent = useRunAgent(folderId, editor?.plugin ?? "")
  const relPath =
    root && tab.path.length > root.length
      ? tab.path.slice(root.replace(/[\\/]+$/, "").length + 1)
      : tab.title
  // 刷新后恢复的 tab、被逐出冷内容的 tab 都是 stale + 空内容，要等补读：拿空串启动，
  // 插件会把读到的文件当成外部改写，以自己的空白为准写回去
  const contentReady =
    tab.content !== "" || !(tab.loading || (tab.stale && !tab.isDirty))
  // 初始内容用于握手期快照；后续内容变更经 externalContent 通道下发，不放进 host 依赖避免每次编辑重建 host。
  // 加载中内容为空时不能提前锁死空串，否则加载完会以空内容启动插件编辑器并反向覆盖磁盘。
  const [initialSnapshot, setInitialSnapshot] = useState(() => ({
    tabId: tab.id,
    ready: contentReady,
    content: tab.content,
  }))
  if (
    initialSnapshot.tabId !== tab.id ||
    (!initialSnapshot.ready && contentReady)
  ) {
    setInitialSnapshot({
      tabId: tab.id,
      ready: contentReady,
      content: tab.content,
    })
  }
  const initialContent =
    initialSnapshot.tabId === tab.id && initialSnapshot.ready
      ? initialSnapshot.content
      : tab.content
  const host = useMemo<PageHost | null>(
    () =>
      editor
        ? {
            plugin: editor.plugin,
            permissions: editor.permissions,
            root,
            project,
            locale,
            context: {
              kind: "editor",
              id: editor.id,
              mode: "edit",
              path: relPath,
              readOnly: tab.readonly,
              content: initialContent,
            },
            onChange: (content) => updateFileTabContent(tab.id, content),
            openFile: (path) => void openFilePreview(path),
            notify: (message, kind) =>
              kind === "error" ? toast.error(message) : toast(message),
            sendToAgent: (text) => void sendToAgent(text),
            runAgent,
          }
        : null,
    [
      editor,
      root,
      project,
      locale,
      relPath,
      tab.readonly,
      initialContent,
      tab.id,
      updateFileTabContent,
      openFilePreview,
      sendToAgent,
      runAgent,
    ]
  )
  // 外层 WorkspacePaneContent 已按 recentHostIds 用 hidden 隐藏保活；一旦挂载过就不再在
  // 切走 Tab 时卸载 iframe，保留画板/插件内部状态（缩放、视口、撤销栈），避免来回重载。
  const [mountedTabId, setMountedTabId] = useState<string | null>(() =>
    visible ? tab.id : null
  )
  if (visible && mountedTabId !== tab.id) {
    setMountedTabId(tab.id)
  }
  if ((!visible && mountedTabId !== tab.id) || !editor || !host) return null
  if (!contentReady) return <ViewerLoading />
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <PluginPageFrame
          page={editor.page}
          host={host}
          externalContent={tab.content}
          acceptFileDrop={!tab.readonly}
          title={tab.title}
        />
      </div>
      <AgentRunStrip folderId={folderId} plugin={editor.plugin} />
    </div>
  )
}

/**
 * 普通本地文件 Viewer 的唯一分发边界：kind 由 `file-viewer-definition` 的纯分类给出，
 * 每类 Viewer 自管加载态、选区上报与定位。非文件文档（transcript、task、diff）
 * 由 Panel 外层分支处理。新增格式：分类 + 这里加一行 + 自己的 Viewer 组件。
 */
const FILE_VIEWERS: Record<
  FileViewerKind,
  (props: FileViewerProps) => ReactNode
> = {
  text: (props) =>
    isTextFileTab(props.tab) ? (
      <Suspense fallback={viewerFallback}>
        <LazyTextFileViewer {...props} tab={props.tab} kind="text" />
      </Suspense>
    ) : null,
  markdown: (props) =>
    isTextFileTab(props.tab) ? (
      <Suspense fallback={viewerFallback}>
        <LazyTextFileViewer {...props} tab={props.tab} kind="markdown" />
      </Suspense>
    ) : null,
  html: (props) =>
    isTextFileTab(props.tab) ? (
      <Suspense fallback={viewerFallback}>
        <LazyTextFileViewer {...props} tab={props.tab} kind="html" />
      </Suspense>
    ) : null,
  notebook: (props) =>
    isTextFileTab(props.tab) ? (
      <Suspense fallback={viewerFallback}>
        <LazyNotebookFileViewer {...props} tab={props.tab} />
      </Suspense>
    ) : null,
  plugin: (props) => <PluginEditorViewer {...props} />,
  image: (props) => <ImageFileViewer {...props} />,
  office: (props) => <OfficeFileViewer {...props} />,
  pdf: (props) =>
    isResourceFileTab(props.tab) ? (
      <PdfFileViewer {...props} tab={props.tab} />
    ) : null,
}

export function FileViewerHost({
  kind,
  ...props
}: FileViewerProps & { kind: FileViewerKind }) {
  return FILE_VIEWERS[kind](props)
}

export const FILE_VIEWER_KINDS = Object.keys(FILE_VIEWERS) as FileViewerKind[]
