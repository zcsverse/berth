"use client"

import {
  BookOpen,
  Code,
  Ellipsis,
  ExternalLink,
  Eye,
  Pencil,
  Send,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { createPortal } from "react-dom"
import { Fragment, type ReactNode } from "react"
import { isDesktop, isRemoteBrowser } from "@/lib/transport"
import { openPath } from "@/lib/platform"
import { toast } from "@/lib/notify"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { cn } from "@/lib/utils"
import { isTextFileTab } from "@/lib/files/file-workspace-tab"
import { useEditorFont } from "@/hooks/use-appearance"
import {
  useOptionalFileViewerRuntime,
  ZoomControls,
} from "@/components/files/file-viewer-runtime"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { isVirtualPreviewPath } from "@/lib/files/file-open-target"
import { sourceKindFromTab } from "@/lib/content-reference/source-kind"
import {
  TAB_TOOLBAR_BUTTON,
  useTabStripActionsEl,
} from "@/components/tabs/workspace-tab-strip"
import type { WorkspacePane } from "@/lib/workspace/workspace-tab-placement"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

/**
 * 阅读区工具栏行（tab 栏下方）：只是槽位，内容由页面经 FileViewerToolbar 放入；
 * 没有页面放内容时整行隐藏（`empty:hidden`），不留空白。
 */
export function FileWorkspaceHeader() {
  const runtime = useOptionalFileViewerRuntime()
  return (
    <div
      ref={runtime?.setToolbarEl}
      data-file-viewer-toolbar
      className="h-10 min-w-0 shrink-0 border-b border-border/50 bg-card ws-transparent-bg empty:hidden"
    />
  )
}

const tabButton = cn(TAB_TOOLBAR_BUTTON, "w-6")

/** 页面 FileTabButton 的落点，排在「⋯」之前。 */
function PageActionsAnchor() {
  const runtime = useOptionalFileViewerRuntime()
  return <span ref={runtime?.setActionsEl} className="contents" />
}

/**
 * tab 栏右侧的文件操作（只为本 pane 当前可见的 tab 渲染）：页面自己的 FileTabButton 在前，
 * 外壳的通用操作全部收在「⋯」里；通用操作只看 tab 与 `capabilities`，不按页面类型分支。
 */
export function FileTabActionBar({ pane }: { pane: WorkspacePane }) {
  const t = useTranslations("Folder.fileWorkspace")
  const tPanel = useTranslations("Folder.fileWorkspacePanel")
  const runtime = useOptionalFileViewerRuntime()
  const slot = useTabStripActionsEl(pane)
  const tab = runtime?.tab ?? null
  const definition = runtime?.definition ?? null
  const tabId = tab?.id ?? null
  const isPreviewActive = useWorkspaceFileStore((state) =>
    tabId ? state.previewFileTabIds.has(tabId) : false
  )
  const isEditing = useWorkspaceFileStore((state) =>
    tabId ? state.editingFileTabIds.has(tabId) : false
  )
  const textZoom = useWorkspaceFileStore((state) =>
    tabId ? (state.fileZoomByTab[tabId] ?? 100) : 100
  )
  const setFileZoom = useWorkspaceFileStore((state) => state.setFileZoom)
  const toggleFileTabPreview = useWorkspaceFileStore(
    (state) => state.toggleFileTabPreview
  )
  const setFileTabEditing = useWorkspaceFileStore(
    (state) => state.setFileTabEditing
  )
  const { editorWordWrap, setEditorWordWrap } = useEditorFont()
  const { label: sendLabel, sendFile } = useSendToAgent()

  if (!runtime || !slot || !tab || !tabId) return null

  const capabilities = definition?.capabilities ?? {}
  const isText = isTextFileTab(tab)
  const localPath =
    tab.kind === "file" && tab.path && !isVirtualPreviewPath(tab.path)
      ? tab.path
      : null
  const canPreview = Boolean(isText && capabilities.sourcePreview)
  const previewing = canPreview && isPreviewActive
  // 阅读 / 编辑切换：可写的文本源码视图才有（HTML 渲染预览时不显示）
  const canToggleEditing = isText && !tab.readonly && !previewing
  const canTextZoom = Boolean(isText && capabilities.zoom && !previewing)
  const canWordWrap = Boolean(isText && capabilities.wordWrap && !previewing)
  const canOpenExternally = Boolean(
    // 远程浏览器也带 Tauri shim（isDesktop 为真），但打开的是宿主机上的应用，手机上不给
    capabilities.openExternal && localPath && isDesktop() && !isRemoteBrowser()
  )

  const openExternally = () => {
    if (!localPath) return
    openPath(localPath).catch((caught: unknown) => {
      toast.error(tPanel("previewOpenExternalFailed"), {
        description: caught instanceof Error ? caught.message : String(caught),
      })
    })
  }

  // 菜单分三组：常用（发送 / 编辑 / 预览）、显示（文字大小 / 换行）、外部打开；组间加分隔线
  const groups: ReactNode[][] = [
    [
      localPath && (
        <DropdownMenuItem
          key="send"
          onSelect={() =>
            void sendFile({
              kind: sourceKindFromTab(tab, { previewMode: previewing }),
              absolutePath: localPath,
              fileName: localPath.split("/").pop() ?? localPath,
            })
          }
        >
          <Send />
          {sendLabel}
        </DropdownMenuItem>
      ),
      canToggleEditing && (
        <DropdownMenuItem key="edit" onSelect={() => setFileTabEditing(tabId)}>
          {isEditing ? <BookOpen /> : <Pencil />}
          {isEditing ? t("stopEditing") : t("startEditing")}
        </DropdownMenuItem>
      ),
      canPreview && (
        <DropdownMenuItem
          key="preview"
          onSelect={() => toggleFileTabPreview(tabId)}
        >
          {previewing ? <Code /> : <Eye />}
          {previewing ? t("editSource") : t("preview")}
        </DropdownMenuItem>
      ),
    ],
    [
      canTextZoom && (
        <div
          key="zoom"
          className="flex items-center justify-between gap-2 px-3 py-1 text-sm"
        >
          <span>{t("textZoom")}</span>
          <div className="flex items-center">
            <ZoomControls
              value={textZoom}
              min={50}
              max={200}
              onZoomIn={() => setFileZoom(tabId, textZoom + 10)}
              onZoomOut={() => setFileZoom(tabId, textZoom - 10)}
              onReset={() => setFileZoom(tabId, 100)}
              zoomInLabel={t("zoomIn")}
              zoomOutLabel={t("zoomOut")}
              resetLabel={t("resetZoom")}
            />
          </div>
        </div>
      ),
      canWordWrap && (
        <DropdownMenuCheckboxItem
          key="wrap"
          checked={editorWordWrap}
          onCheckedChange={setEditorWordWrap}
          onSelect={(event) => event.preventDefault()}
        >
          {t("wordWrap")}
        </DropdownMenuCheckboxItem>
      ),
    ],
    [
      canOpenExternally && (
        <DropdownMenuItem key="external" onSelect={openExternally}>
          <ExternalLink />
          {t("openExternal")}
        </DropdownMenuItem>
      ),
    ],
  ]
    .map((group) => group.filter(Boolean))
    .filter((group) => group.length > 0)

  return createPortal(
    <>
      <PageActionsAnchor />
      {groups.length > 0 && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger
            className={tabButton}
            aria-label={t("moreActions")}
            title={t("moreActions")}
          >
            <Ellipsis className="h-3.5 w-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-48">
            {groups.map((group, index) => (
              <Fragment key={index}>
                {index > 0 && <DropdownMenuSeparator />}
                {group}
              </Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>,
    slot
  )
}
