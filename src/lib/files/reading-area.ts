import { isConversationPaneShown } from "@/hooks/workspace/use-conversation-pane-shown"
import { readWorkspaceLayoutProjection } from "@/hooks/workspace/use-workspace-layout"
import { useDeviceSnapshotStore } from "@/lib/devices"
import {
  isTextFileTab,
  type FileWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import {
  resolveWorkspaceTabContext,
  workspaceTabContextDocumentId,
} from "@/lib/files/workspace-context-registry"
import { splitAbsPath } from "@/lib/files/file-open-target"
import { joinFsPath } from "@/lib/files/path-utils"
import { loadPdfReadingPosition } from "@/lib/pdf/pdf-reading-position"
import { parseDeviceRef } from "@/lib/transport/device"
import { WORKSPACE_PANES } from "@/lib/workspace/workspace-pane-model"
import type { SourceSpan } from "@/pointer"
import { useReportedSelection } from "@/pointer/reported-selection"
import { useAppUiStore } from "@/stores/app-ui-store"
import { registeredDocument } from "@/stores/document-context-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"

/** 单份正文交给宿主的上限；超过时截断并标 `truncated`。 */
const MAX_CONTENT_CHARS = 2 * 1024 * 1024

export interface ReadingSelection {
  text: string
  location?: string
}

export interface ReadingTab {
  id: string
  kind: string
  title: string
  /** 在它所在设备上的路径。 */
  path?: string
  /** 设备名；别的设备上的文件才有，宿主不能按路径去读。 */
  device?: string
  url?: string
  active?: true
  unsaved?: true
  /** 正在看的 PDF 停在哪一页。 */
  page?: number
  /** 只在页面掌握着磁盘上没有的正文时给出；否则宿主按路径或内置浏览器去取。 */
  content?: string
  truncated?: true
  selection?: ReadingSelection
}

export interface TreeSelection {
  /** 在它所在设备上的路径。 */
  path: string
  kind: "file" | "folder"
  /** 设备名；别的设备上的项目才有。 */
  device?: string
}

/** 查看器定位转成人和 Agent 都看得懂的写法。 */
function spanLocation(span: SourceSpan | undefined): string | undefined {
  switch (span?.unit) {
    case "lines":
      return `lines ${span.start}-${span.end}`
    case "page":
      return `page ${span.page}`
    case "office":
      return span.paths.join(",").slice(0, 512)
    case "element":
      return span.selector.slice(0, 512)
    default:
      return undefined
  }
}

/** 用户正在看的标签：当前标签必须真的显示在某个可见的标签组里。 */
function activeReadingTab(): FileWorkspaceTab | null {
  const { fileTabs, activeFileTabId } = useWorkspaceFileStore.getState()
  const { auxPanelOpen, mobileLayout } = useAppUiStore.getState()
  const projection = readWorkspaceLayoutProjection()
  const tab = fileTabs.find((item) => item.id === activeFileTabId)
  if (!tab) return null
  if (mobileLayout)
    return !auxPanelOpen && projection.activePane === "files" ? tab : null
  const shown = WORKSPACE_PANES.some((pane) => {
    const paneShown =
      pane === "conversation"
        ? isConversationPaneShown()
        : projection.mode === "fusion"
    const ref = projection.activeTabByPane[pane]
    return paneShown && ref?.kind === "file" && ref.id === tab.id
  })
  return shown ? tab : null
}

function selectionIn(tab: FileWorkspaceTab): ReadingSelection | undefined {
  const source = useReportedSelection.getState().lastSource
  // 网页里的选区由宿主读网页时一并取回，这里只有文件和待办的选区。
  const here =
    source?.identity.type === "file"
      ? source.identity.path === tab.path
      : source?.identity.type === "todo" &&
        tab.kind === "todo" &&
        source.identity.id === tab.todoId
  if (!source || !here) return undefined
  const location = spanLocation(source.span)
  return { text: source.excerpt, ...(location && { location }) }
}

/** 查看器存的阅读位置就是当前页，不另外上报；没存过就是刚打开，停在第 1 页。 */
function pdfPage(tab: FileWorkspaceTab): number | undefined {
  if (tab.kind !== "file" || !/\.pdf$/i.test(tab.path)) return undefined
  const io = splitAbsPath(tab.path)
  return (
    (io && loadPdfReadingPosition({ rootPath: io.rootPath, path: io.ioPath }))
      ?.page ?? 1
  )
}

function contentOf(tab: FileWorkspaceTab): string | undefined {
  switch (tab.kind) {
    case "browser":
    // 待办的正文宿主自己有
    case "todo":
      return undefined
    case "file":
      // 别的设备上的文件宿主读不到，把已经载入的正文交给它
      return isTextFileTab(tab) &&
        (tab.isDirty || (!tab.loading && parseDeviceRef(tab.path)))
        ? tab.content
        : undefined
    case "diff":
    case "rich-diff":
      return resolveWorkspaceTabContext(tab).document.content ?? undefined
    default: {
      const registered = registeredDocument(
        workspaceTabContextDocumentId(tab)
      )?.content
      if (registered) return registered
      // 其余面板没有单独的正文来源：读它渲染出来的文字，与用户看到的一致。
      const host = document.querySelector<HTMLElement>(
        `[data-reading-tab="${CSS.escape(tab.id)}"]`
      )
      return (host?.innerText ?? host?.textContent)?.trim() || undefined
    }
  }
}

/** 本机身份的路径换成真实路径与设备名；本机的只有路径。 */
function placeOf(path: string): { path: string; device?: string } {
  const ref = parseDeviceRef(path)
  if (!ref) return { path }
  const name = useDeviceSnapshotStore
    .getState()
    .devices.find(({ id }) => id === ref.deviceId)?.name
  return { path: ref.value, device: name ?? String(ref.deviceId) }
}

function describe(
  tab: FileWorkspaceTab,
  active: FileWorkspaceTab | null
): ReadingTab {
  const content = contentOf(tab)
  const isActive = tab === active
  const page = isActive ? pdfPage(tab) : undefined
  const selection = isActive ? selectionIn(tab) : undefined
  return {
    id: workspaceTabContextDocumentId(tab),
    kind: tab.kind,
    title: tab.title,
    ...(tab.path && placeOf(tab.path)),
    ...(tab.kind === "browser" && { url: tab.url }),
    ...(isActive && { active: true as const }),
    ...(isTextFileTab(tab) && tab.isDirty && { unsaved: true as const }),
    ...(page && { page }),
    ...(content !== undefined && {
      content: content.slice(0, MAX_CONTENT_CHARS),
    }),
    ...(content &&
      content.length > MAX_CONTENT_CHARS && { truncated: true as const }),
    ...(selection && { selection }),
  }
}

/** 文件树里选中的行；树没显示、或只选中了正在看的文件时不给。 */
function selectedInTree(
  active: FileWorkspaceTab | null
): TreeSelection[] | undefined {
  const tree = document.querySelector<HTMLElement>("[data-file-tree-root]")
  const root = tree?.dataset.fileTreeRoot
  // 侧栏收起时整块 inert，搜索文件时树是 display: none
  if (!tree || !root || tree.closest("[inert]")) return undefined
  if (tree.checkVisibility?.() === false) return undefined
  const items = [
    ...tree.querySelectorAll('[role="treeitem"][aria-selected="true"]'),
  ].flatMap((item): TreeSelection[] => {
    // 文件的路径在这一行上，目录的在它里面的标题按钮上
    const row = item.matches("[data-tree-row-path]")
      ? item
      : item.querySelector("[data-tree-row-path]")
    const relPath = row?.getAttribute("data-tree-row-path")
    if (relPath == null) return []
    return [
      {
        path: joinFsPath(root, relPath),
        kind: item.hasAttribute("aria-expanded") ? "folder" : "file",
      },
    ]
  })
  if (items.length === 0) return undefined
  if (items.length === 1 && items[0].path === active?.path) return undefined
  return items.map((item) => ({ ...item, ...placeOf(item.path) }))
}

/** 所有打开的标签，正在看的那个另带页码和选区；以及文件树里选中的。 */
export function listReadingArea(): {
  open: ReadingTab[]
  tree?: TreeSelection[]
} {
  const active = activeReadingTab()
  const tree = selectedInTree(active)
  return {
    ...(tree && { tree }),
    open: useWorkspaceFileStore
      .getState()
      .fileTabs.map((tab) => describe(tab, active)),
  }
}
