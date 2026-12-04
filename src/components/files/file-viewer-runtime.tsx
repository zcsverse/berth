"use client"

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"
import type { LucideIcon } from "lucide-react"
import { Minus, Plus } from "lucide-react"
import {
  fileViewerDefinitionFromTab,
  type FileViewerDefinition,
} from "@/lib/files/file-viewer-definition"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { fileTabsForFolderScope } from "@/lib/workspace/tab-scope"
import { usePluginViewsStore } from "@/lib/plugins/plugin-views"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { cn } from "@/lib/utils"

/**
 * 阅读区页面与外壳的约定（页面自己决定放什么，外壳不按 tab 类型猜）：
 *
 *   <FileViewerToolbar>…</FileViewerToolbar>   // tab 栏下方的工具栏行：宽控件（分页、筛选、搜索）
 *   <FileTabButton icon={…} label={…} … />     // tab 栏右侧：页面自己的图标开关
 *
 * 两者都经 portal 渲染进外壳的槽位，状态仍归页面所有；没有页面往工具栏行里放东西，这一行就不出现。
 * 发给 Agent、编辑、预览、缩放、换行、外部打开等通用操作由外壳按 `capabilities` 放在 tab 栏右侧。
 */
export interface FileViewerRuntimeValue {
  tab: FileWorkspaceTab | null
  definition: FileViewerDefinition | null
  /** 工具栏行的宿主元素（FileWorkspaceHeader 挂载） */
  toolbarEl: HTMLElement | null
  setToolbarEl: (el: HTMLElement | null) => void
  /** tab 栏右侧页面按钮的宿主元素（只有可见 tab 的 FileTabActionBar 挂载） */
  actionsEl: HTMLElement | null
  setActionsEl: (el: HTMLElement | null) => void
}

const FileViewerRuntimeContext = createContext<FileViewerRuntimeValue | null>(
  null
)

/** 一个文件 tab 宿主的局部上下文：当前 tab、阅读器定义与两个工具栏槽位。 */
export function FileViewerRuntimeProvider({
  tabId,
  children,
}: {
  tabId?: string
  children: ReactNode
}) {
  const fileTabs = useWorkspaceFileStore((state) => state.fileTabs)
  const activeFileTabId = useWorkspaceFileStore(
    (state) => state.activeFileTabId
  )
  const { activeFolderId } = useActiveFolder()
  const allFolders = useAppWorkspaceStore((state) => state.allFolders)
  const visibleFileTabs = useMemo(
    () => fileTabsForFolderScope(fileTabs, activeFolderId, allFolders),
    [activeFolderId, allFolders, fileTabs]
  )
  const tab = useMemo(
    () =>
      (tabId
        ? fileTabs.find((candidate) => candidate.id === tabId)
        : visibleFileTabs.find(
            (candidate) => candidate.id === activeFileTabId
          )) ?? null,
    [activeFileTabId, fileTabs, tabId, visibleFileTabs]
  )
  const editorSuffixes = usePluginViewsStore((state) => state.editorSuffixes)
  const definition = useMemo(
    () => (tab ? fileViewerDefinitionFromTab(tab, editorSuffixes) : null),
    [tab, editorSuffixes]
  )
  const [toolbarEl, setToolbarEl] = useState<HTMLElement | null>(null)
  const [actionsEl, setActionsEl] = useState<HTMLElement | null>(null)
  const value = useMemo<FileViewerRuntimeValue>(
    () => ({
      tab,
      definition,
      toolbarEl,
      setToolbarEl,
      actionsEl,
      setActionsEl,
    }),
    [tab, definition, toolbarEl, actionsEl]
  )

  return (
    <FileViewerRuntimeContext.Provider value={value}>
      {children}
    </FileViewerRuntimeContext.Provider>
  )
}

export function useOptionalFileViewerRuntime(): FileViewerRuntimeValue | null {
  return useContext(FileViewerRuntimeContext)
}

/** 页面的工具栏行内容；子元素自己负责布局（通常 `flex h-full items-center px-3`）。 */
export function FileViewerToolbar({ children }: { children: ReactNode }) {
  const el = useOptionalFileViewerRuntime()?.toolbarEl
  return el ? createPortal(children, el) : null
}

/** 工具栏里的图标按钮样式（工具栏行与 tab 栏右侧共用）。 */
export const FILE_TOOLBAR_BUTTON =
  "flex h-7 w-7 shrink-0 items-center justify-center rounded hover:bg-primary/8 transition-colors disabled:pointer-events-none disabled:opacity-35"

/** 页面自己的图标开关，显示在 tab 栏右侧（只在该 tab 可见时出现）。 */
export function FileTabButton({
  icon: Icon,
  label,
  title,
  onClick,
  pressed,
  className,
}: {
  icon: LucideIcon
  label: string
  /** 悬停提示，默认同 label */
  title?: string
  onClick: () => void
  /** 开关类按钮的当前状态；开启时高亮 */
  pressed?: boolean
  className?: string
}) {
  const el = useOptionalFileViewerRuntime()?.actionsEl
  if (!el) return null
  return createPortal(
    <button
      type="button"
      onClick={onClick}
      className={cn(
        FILE_TOOLBAR_BUTTON,
        "h-6 w-6 text-muted-foreground hover:text-foreground",
        pressed && "text-primary",
        className
      )}
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
    >
      <Icon className="h-3.5 w-3.5" />
    </button>,
    el
  )
}

export interface ZoomControlsProps {
  value: number
  min: number
  max: number
  onZoomIn: () => void
  onZoomOut: () => void
  onReset?: () => void
  zoomInLabel: string
  zoomOutLabel: string
  /** 有 onReset 时必填 */
  resetLabel?: string
}

/** 「− 100% +」缩放组；有 onReset 时点百分比恢复默认。 */
export function ZoomControls({
  value,
  min,
  max,
  onZoomIn,
  onZoomOut,
  onReset,
  zoomInLabel,
  zoomOutLabel,
  resetLabel,
}: ZoomControlsProps) {
  return (
    <>
      <button
        type="button"
        onClick={onZoomOut}
        disabled={value <= min}
        className={FILE_TOOLBAR_BUTTON}
        aria-label={zoomOutLabel}
        title={zoomOutLabel}
      >
        <Minus className="h-4 w-4" />
      </button>
      {onReset ? (
        <button
          type="button"
          onClick={onReset}
          className="min-w-12 rounded px-1.5 py-1 text-center text-xs tabular-nums text-muted-foreground hover:bg-primary/8"
          aria-label={resetLabel}
          title={resetLabel}
        >
          {value}%
        </button>
      ) : (
        <span className="min-w-12 px-1.5 py-1 text-center text-xs tabular-nums text-muted-foreground">
          {value}%
        </span>
      )}
      <button
        type="button"
        onClick={onZoomIn}
        disabled={value >= max}
        className={FILE_TOOLBAR_BUTTON}
        aria-label={zoomInLabel}
        title={zoomInLabel}
      >
        <Plus className="h-4 w-4" />
      </button>
    </>
  )
}

export type WheelZoomDirection = "in" | "out"

// 鼠标滚轮一格约 100–120px，触控板双指捏合每帧约 2–10px；按阈值累积可避免触控板一次捏合飙满。
const WHEEL_ZOOM_THRESHOLD = 40
const WHEEL_ZOOM_IDLE_RESET_MS = 200

/**
 * 为阅读区滚动容器绑定 Ctrl/Cmd + 滚轮（以及触控板双指捏合）缩放。
 * 手机/平板触摸屏不派发 wheel 事件，不会干扰移动端滚动与缩放。
 */
export function bindCtrlWheelZoom(
  element: HTMLElement,
  onZoom: (direction: WheelZoomDirection) => void
): () => void {
  let accumulated = 0
  let lastTimestamp = 0

  const handleWheel = (event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()

    if (event.deltaY === 0) return

    const now = event.timeStamp || Date.now()
    if (now - lastTimestamp > WHEEL_ZOOM_IDLE_RESET_MS) {
      accumulated = 0
    }
    lastTimestamp = now

    const normalizedDelta =
      event.deltaMode === 1
        ? event.deltaY * 40
        : event.deltaMode === 2
          ? event.deltaY * 400
          : event.deltaY

    if (
      accumulated !== 0 &&
      Math.sign(accumulated) !== Math.sign(normalizedDelta)
    ) {
      accumulated = 0
    }
    accumulated += normalizedDelta

    if (Math.abs(accumulated) < WHEEL_ZOOM_THRESHOLD) return
    const direction: WheelZoomDirection = accumulated < 0 ? "in" : "out"
    // 单次事件最多步进一档并清零，避免鼠标一格（100–120px）连跳多档。
    accumulated = 0
    onZoom(direction)
  }

  element.addEventListener("wheel", handleWheel, { passive: false })
  return () => {
    element.removeEventListener("wheel", handleWheel)
  }
}

/** 在 Ref 指向的容器上启用 Ctrl/Cmd + 滚轮缩放。 */
export function useCtrlWheelZoom(
  ref: RefObject<HTMLElement | null>,
  onZoom: (direction: WheelZoomDirection) => void,
  enabled = true
) {
  const onZoomRef = useRef(onZoom)
  useEffect(() => {
    onZoomRef.current = onZoom
  }, [onZoom])

  useEffect(() => {
    if (!enabled) return
    const element = ref.current
    if (!element) return
    return bindCtrlWheelZoom(element, (direction) =>
      onZoomRef.current(direction)
    )
  }, [ref, enabled])
}
