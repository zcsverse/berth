"use client"

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { defaultFilter } from "cmdk"
import { ChevronDown, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { create } from "zustand"
import { useIsMobile } from "@/hooks/use-mobile"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useTabActions, useTabStore } from "@/contexts/tab-context"
import type { TabItem as TabItemData } from "@/contexts/tab-context"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useWorkspaceLayoutProjection } from "@/hooks/workspace/use-workspace-layout"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import {
  isBornGlobalTab,
  type FileWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import { isVirtualPreviewPath } from "@/lib/files/file-open-target"
import { isTerminalTab } from "@/lib/workspace/primary-tabs"
import { fileTabFolderScope, otherTabsToClose } from "@/lib/workspace/tab-scope"
import { memberLabel, projectName } from "@/lib/workspace/projects"
import { useAppUiStore } from "@/stores/app-ui-store"
import { terminateTerminalSession } from "@/lib/api"
import { confirmDialog } from "@/lib/platform"
import {
  busyTerminalCount,
  useAgentPaneStore,
} from "@/lib/terminal/agent-panes"
import {
  workspaceTabKey,
  type WorkspacePane,
  type WorkspaceTabRef,
} from "@/lib/workspace/workspace-tab-placement"
import {
  FileTabIcon,
  FileWorkspaceTabItem,
} from "@/components/files/file-workspace-tab-item"
import { TabItem, usePrimaryTabFace } from "@/components/tabs/tab-item"
import { SessionStatus } from "@/components/sidebar/session-row"
import { getRelativeOrCleanPath } from "@/components/layout/status-bar/active-path-status"
import { MiddleTruncate } from "@/components/ui/list-row"
import { cn } from "@/lib/utils"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"

/**
 * tab 栏右侧的操作槽位，按 pane 一个：当前可见文件 tab 的 FileTabActionBar 经 portal 渲染进来。
 * 槽位为空（非文件 tab、没有 tab）时 `empty:hidden` 不占位。
 */
const useTabStripActionSlots = create<
  Partial<Record<WorkspacePane, HTMLElement | null>>
>(() => ({}))

export function useTabStripActionsEl(pane: WorkspacePane) {
  return useTabStripActionSlots((slots) => slots[pane] ?? null)
}

export function TabStripActionsSlot({ pane }: { pane: WorkspacePane }) {
  const setEl = useCallback(
    (el: HTMLDivElement | null) =>
      useTabStripActionSlots.setState({ [pane]: el }),
    [pane]
  )
  return (
    <div
      ref={setEl}
      className="flex shrink-0 items-center gap-0.5 px-1.5 py-1.5 ws-strip-line empty:hidden"
    />
  )
}

interface WorkspaceTabStripProps {
  pane: WorkspacePane
  /** Global tabs that remain ahead of regular tabs in this pane；参数是全部标签菜单，由前置 tab 放进自己的 actions。 */
  leadingTabs?: (tabListMenu: ReactNode) => ReactNode
  /** 前置 tab（辅助面板的群组）占着选中态：本组 tab 都画成未选中。 */
  leadingActive?: boolean
  /** 选中本组任一 tab 后调用（含点已选中的那个）。 */
  onTabSelected?: () => void
  /** 紧跟最后一个 tab 的控件（新建）；tab 溢出时列表自己滚动，它留在可见处。 */
  afterTabs?: ReactNode
  /** 条尾固定控件（手机浏览器里的辅助面板开关等），排在文件操作之后。 */
  trailing?: ReactNode
  className?: string
}

interface WorkspaceTabEntry {
  key: string
  ref: WorkspaceTabRef
  primaryTab?: TabItemData
  fileTab?: FileWorkspaceTab
}

function tabEntries(
  refs: readonly WorkspaceTabRef[],
  primaryTabs: readonly TabItemData[],
  fileTabs: readonly FileWorkspaceTab[]
): WorkspaceTabEntry[] {
  const primaryById = new Map(primaryTabs.map((tab) => [tab.id, tab]))
  const fileById = new Map(fileTabs.map((tab) => [tab.id, tab]))
  return refs.flatMap<WorkspaceTabEntry>((ref) => {
    if (ref.kind === "global") return []
    if (ref.kind === "primary") {
      const primaryTab = primaryById.get(ref.id)
      return primaryTab ? [{ key: workspaceTabKey(ref), ref, primaryTab }] : []
    }
    const fileTab = fileById.get(ref.id)
    return fileTab ? [{ key: workspaceTabKey(ref), ref, fileTab }] : []
  })
}

// 钉住的终端和全局的文件类标签不随批量关闭，只能单独关
const closesWithOthers = (entry: WorkspaceTabEntry) =>
  entry.primaryTab?.isPinned !== true && entry.fileTab?.lifetime !== "global"

/**
 * Both panes use one ordered workspace-tab projection. Domain adapters retain
 * close/pin/file semantics, while selection, ordering and cross-pane movement
 * are managed once here.
 */
export const WorkspaceTabStrip = memo(function WorkspaceTabStrip({
  pane,
  leadingTabs,
  leadingActive = false,
  onTabSelected,
  afterTabs,
  trailing,
  className,
}: WorkspaceTabStripProps) {
  const t = useTranslations("Folder.tabs")
  const primaryTabs = useTabStore((state) => state.tabs)
  // 只订阅本 pane 相关的切片，避免其他分栏切 tab / 拖拽带动无关 tab 条重渲染。
  const {
    paneFileTabs,
    paneOrderedTabs,
    allFileTabs,
    allOrderedTabs,
    activeWorkspaceTab,
    paneActiveTabRef,
    dragging,
    dragOverPane,
    dragInsertIndex,
    canSplitFilesPane,
  } = useWorkspaceLayoutProjection(
    ({
      fileTabsByPane,
      orderedTabsByPane,
      orderedWorkspaceTabs,
      activeWorkspaceTab,
      activeTabByPane,
      dragging,
      dragOverPane,
      dragInsertIndex,
    }) => ({
      paneFileTabs: fileTabsByPane[pane],
      paneOrderedTabs: orderedTabsByPane[pane],
      // 主栏的「全部标签」列出所有打开的，含右栏和辅助面板的终端
      allFileTabs: pane === "files" ? fileTabsByPane : null,
      allOrderedTabs: pane === "files" ? orderedWorkspaceTabs : null,
      activeWorkspaceTab,
      paneActiveTabRef: activeTabByPane[pane],
      dragging,
      dragOverPane: dragOverPane === pane ? pane : null,
      dragInsertIndex: dragOverPane === pane ? dragInsertIndex : null,
      canSplitFilesPane: pane === "files" && orderedTabsByPane.files.length > 1,
    })
  )
  const selectWorkspaceTab = useWorkspaceLayoutStore(
    (state) => state.selectWorkspaceTab
  )
  const moveWorkspaceTab = useWorkspaceLayoutStore(
    (state) => state.moveWorkspaceTab
  )
  const { closeFileTab, closeOtherFileTabs } = useWorkspaceRuntimeActions()
  const toggleFileTabGlobal = useWorkspaceFileStore(
    (state) => state.toggleFileTabGlobal
  )
  const { closeTab, closeOtherTabs, pinTab } = useTabActions()
  const allFolders = useAppWorkspaceStore((state) => state.allFolders)
  const { activeFolderId } = useActiveFolder()
  const branches = useAppWorkspaceStore((state) => state.branches)
  const isMobile = useIsMobile()

  const entries = useMemo(
    () => tabEntries(paneOrderedTabs, primaryTabs, paneFileTabs),
    [paneFileTabs, paneOrderedTabs, primaryTabs]
  )
  const listedEntries = useMemo(
    () =>
      allOrderedTabs && allFileTabs
        ? tabEntries(
            allOrderedTabs,
            primaryTabs,
            Object.values(allFileTabs).flat()
          )
        : entries,
    [allFileTabs, allOrderedTabs, entries, primaryTabs]
  )

  const paneActiveTab = leadingActive ? null : paneActiveTabRef
  const selectTab = useCallback(
    (ref: WorkspaceTabRef) => {
      selectWorkspaceTab(ref)
      onTabSelected?.()
    },
    [onTabSelected, selectWorkspaceTab]
  )
  const selectListed = useCallback(
    (ref: WorkspaceTabRef) => {
      selectTab(ref)
      // 选的是辅助面板里的终端：面板收着就展开
      if (useWorkspaceLayoutStore.getState().activePane === "conversation")
        useAppUiStore.getState().setAuxPanelOpen(true)
    },
    [selectTab]
  )
  const folderIndex = useMemo(() => {
    const map = new Map<number, { name: string }>()
    for (const folder of allFolders) map.set(folder.id, { name: folder.name })
    return map
  }, [allFolders])

  // tab 按项目显示后 main 与 worktree 的同名文件会并排：同名的标题带成员名。
  const fileMembers = useMemo(() => {
    const files = entries.flatMap((entry) =>
      entry.fileTab ? [entry.fileTab] : []
    )
    const counts = new Map<string, number>()
    for (const file of files)
      counts.set(file.title, (counts.get(file.title) ?? 0) + 1)
    const labels = new Map<string, string>()
    for (const file of files) {
      if ((counts.get(file.title) ?? 0) < 2) continue
      const owner = fileTabFolderScope(file, allFolders)
      const folder = allFolders.find((item) => item.id === owner)
      if (folder) labels.set(file.id, memberLabel(folder))
    }
    return labels
  }, [allFolders, entries])

  const scrollRef = useRef<HTMLDivElement>(null)
  // While a tab is dragged it leaves every strip; the target strip shows a
  // same-width gap where it would land (`workspace-tab-drag-controller`).
  const draggingKey = dragging ? workspaceTabKey(dragging) : null
  const displayedEntries = useMemo(
    () =>
      draggingKey
        ? entries.filter((entry) => entry.key !== draggingKey)
        : entries,
    [draggingKey, entries]
  )
  const gapIndex = draggingKey && dragOverPane === pane ? dragInsertIndex : null
  // 打开时就是全局的排在最前，与项目自己的标签之间隔一条细线
  const firstRegular = displayedEntries.findIndex(
    (entry) => !entry.fileTab || !isBornGlobalTab(entry.fileTab)
  )
  const activeIndex = displayedEntries.findIndex(
    (entry) =>
      paneActiveTab != null &&
      workspaceTabKey(entry.ref) === workspaceTabKey(paneActiveTab)
  )

  useEffect(() => {
    if (
      !activeWorkspaceTab ||
      activeWorkspaceTab.kind === "global" ||
      !scrollRef.current
    ) {
      return
    }
    const root = scrollRef.current
    const selector =
      activeWorkspaceTab.kind === "primary"
        ? `[data-tab-id="${activeWorkspaceTab.id}"]`
        : `[data-file-tab-id="${activeWorkspaceTab.id}"]`
    // 下一帧再量，只滚 tab 条自己：提交阶段的 scrollIntoView 会强制排版并滚动祖先，
    // 切项目时单这一步就近 100ms；没溢出（常见情况）直接跳过。
    const frame = requestAnimationFrame(() => {
      const tab = root.querySelector<HTMLElement>(selector)
      const list = tab?.closest<HTMLElement>('[role="tablist"]')
      if (!tab || !list || list.scrollWidth <= list.clientWidth) return
      const box = list.getBoundingClientRect()
      const rect = tab.getBoundingClientRect()
      if (rect.left < box.left) list.scrollLeft -= box.left - rect.left
      else if (rect.right > box.right) list.scrollLeft += rect.right - box.right
    })
    return () => cancelAnimationFrame(frame)
  }, [activeWorkspaceTab])

  // 批量关闭会结束终端进程：里面有没干完的先确认
  const confirmEnding = useCallback(
    async (tabs: readonly TabItemData[]) => {
      const count = busyTerminalCount(
        useAgentPaneStore.getState().rows,
        new Set(
          tabs.flatMap((tab) => (isTerminalTab(tab) ? [tab.terminalId] : []))
        )
      )
      return count === 0 || confirmDialog(t("confirmEndBusy", { count }))
    },
    [t]
  )

  const handleCloseOthers = useCallback(
    async (tabId: string) => {
      const closing = otherTabsToClose(
        useTabStore.getState().tabs,
        tabId,
        activeFolderId
      )
      if (await confirmEnding(closing)) closeOtherTabs(tabId)
    },
    [activeFolderId, closeOtherTabs, confirmEnding]
  )

  const closeListed = useCallback(
    async (entry: WorkspaceTabEntry) => {
      if (!entry.primaryTab) closeFileTab(entry.ref.id)
      else if (await confirmEnding([entry.primaryTab])) closeTab(entry.ref.id)
    },
    [closeFileTab, closeTab, confirmEnding]
  )

  const handleCloseToRight = useCallback(
    async (targetIndex: number) => {
      const rightEntries = displayedEntries
        .slice(targetIndex + 1)
        .filter(closesWithOthers)
      if (rightEntries.length === 0) return
      const closing = rightEntries.flatMap((entry) => entry.primaryTab ?? [])
      if (!(await confirmEnding(closing))) return

      const currentActiveKey =
        paneActiveTab != null ? workspaceTabKey(paneActiveTab) : null
      const willCloseActive = rightEntries.some(
        (entry) => workspaceTabKey(entry.ref) === currentActiveKey
      )
      if (willCloseActive) {
        const targetEntry = displayedEntries[targetIndex]
        if (targetEntry) {
          selectWorkspaceTab(targetEntry.ref)
        }
      }

      for (const entry of rightEntries) {
        if (entry.ref.kind === "primary") {
          const primary = primaryTabs.find((t) => t.id === entry.ref.id)
          if (primary && isTerminalTab(primary)) {
            void terminateTerminalSession(primary.terminalId).catch(() => {})
          }
          closeTab(entry.ref.id)
        } else {
          closeFileTab(entry.ref.id)
        }
      }
    },
    [
      closeFileTab,
      closeTab,
      confirmEnding,
      displayedEntries,
      paneActiveTab,
      primaryTabs,
      selectWorkspaceTab,
    ]
  )

  // 传给 tab 的回调身份不变，只在调用时读当前列表。
  const latest = useRef({ displayedEntries, handleCloseToRight })
  useLayoutEffect(() => {
    latest.current = { displayedEntries, handleCloseToRight }
  })
  const closeToRightOf = useCallback((ref: WorkspaceTabRef) => {
    const key = workspaceTabKey(ref)
    const index = latest.current.displayedEntries.findIndex(
      (entry) => entry.key === key
    )
    if (index >= 0) void latest.current.handleCloseToRight(index)
  }, [])
  const pinFileTab = useCallback(
    (tabId: string) => toggleFileTabGlobal(tabId, activeFolderId),
    [activeFolderId, toggleFileTabGlobal]
  )

  // 拖动让位、开关 tab 时，位置变了的 tab 从旧位置滑到新位置（FLIP，Web Animations）。
  // 只在顺序、数量或拖动缺口变化时读布局，标题等变化不触发强制同步布局。
  const listRef = useRef<HTMLDivElement>(null)
  const tabLefts = useRef(new Map<string, number>())
  const layoutSignature = `${displayedEntries.map((e) => e.key).join("\n")}|${gapIndex}`
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const next = new Map<string, number>()
    for (const el of list.querySelectorAll<HTMLElement>(
      "[data-workspace-tab-key]"
    )) {
      const key = el.dataset.workspaceTabKey ?? ""
      const left = el.offsetLeft
      next.set(key, left)
      const previous = tabLefts.current.get(key)
      if (previous !== undefined && previous !== left) {
        el.animate(
          [
            { transform: `translateX(${previous - left}px)` },
            { transform: "none" },
          ],
          { duration: 150, easing: "ease-out" }
        )
      }
    }
    tabLefts.current = next
  }, [layoutSignature])

  // A split needs a tab left behind, so a lone left tab can't split right.
  // 手机主区不渲染右栏，移过去的 tab 就看不见了。
  const groupMove = isMobile
    ? undefined
    : canSplitFilesPane
      ? "files-split"
      : pane === "files-split"
        ? "files"
        : undefined

  if (
    dragging === null &&
    displayedEntries.length === 0 &&
    leadingTabs == null &&
    afterTabs == null &&
    trailing == null
  ) {
    return null
  }

  const gap = (
    <div
      key="drag-gap"
      data-workspace-tab-placeholder
      aria-hidden
      className="h-full shrink-0 pt-1.5"
      style={{ width: "var(--berth-tab-drag-width)" }}
    >
      <div className="h-full rounded-t-lg bg-foreground/5" />
    </div>
  )

  const sectionLine = (
    <div
      key="section-line"
      data-workspace-tab-section-line
      aria-hidden
      className="flex h-full shrink-0 items-center px-2.5 pb-1.5 ws-strip-line"
    >
      <div className="h-5 w-px bg-foreground/50" />
    </div>
  )
  const draggingGlobal =
    dragging?.kind === "file" && dragging.section === "global"

  const tabListMenu =
    listedEntries.length > 1 ? (
      <TabListMenu
        entries={listedEntries}
        activeKey={paneActiveTab ? workspaceTabKey(paneActiveTab) : null}
        onSelect={selectListed}
        onClose={closeListed}
      />
    ) : null

  return (
    <div
      data-workspace-pane={pane}
      data-workspace-tab-strip={pane}
      className={cn(
        "flex h-full min-w-0 flex-1 items-stretch overflow-hidden",
        className
      )}
    >
      <div
        ref={scrollRef}
        data-workspace-tab-scroll
        className="flex h-full min-w-0 items-stretch overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {leadingTabs?.(tabListMenu)}
        <div
          ref={listRef}
          role="tablist"
          // 滚动条隐藏：竖向滚轮横向滚动 tab 条
          onWheel={(event) => {
            if (event.deltaX === 0)
              event.currentTarget.scrollLeft += event.deltaY
          }}
          className={cn(
            // Chrome-style tab squeeze: the list yields (`shrink` + `min-w-0`) so
            // items trade width fairly down to their min width; past that the
            // list itself scrolls instead of squeezing titles away.
            "flex min-w-0 shrink items-stretch gap-0 overflow-x-auto overflow-y-hidden pr-2 pt-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            leadingTabs == null && "pl-2"
          )}
        >
          {displayedEntries.flatMap((entry, index) => {
            const adjacentActive =
              activeIndex < 0
                ? undefined
                : index === activeIndex - 1
                  ? "before"
                  : index === activeIndex + 1
                    ? "after"
                    : undefined
            const active =
              paneActiveTab != null &&
              workspaceTabKey(entry.ref) === workspaceTabKey(paneActiveTab)
            const hasTabsToRight = displayedEntries
              .slice(index + 1)
              .some(closesWithOthers)
            const item = entry.primaryTab ? (
              <TabItem
                key={entry.key}
                tab={entry.primaryTab}
                isActive={active}
                adjacentActive={adjacentActive}
                folderName={
                  entry.primaryTab.folderId != null
                    ? (folderIndex.get(entry.primaryTab.folderId)?.name ?? null)
                    : null
                }
                folderBranch={
                  entry.primaryTab.folderId != null
                    ? (branches.get(entry.primaryTab.folderId) ?? null)
                    : null
                }
                onSwitch={selectTab}
                onClose={closeTab}
                onCloseOthers={handleCloseOthers}
                onCloseToRight={closeToRightOf}
                hasTabsToRight={hasTabsToRight}
                onPin={pinTab}
                dragRef={entry.ref}
                groupMove={groupMove}
                onMoveToGroup={moveWorkspaceTab}
              />
            ) : entry.fileTab ? (
              <FileWorkspaceTabItem
                key={entry.key}
                tab={entry.fileTab}
                member={fileMembers.get(entry.fileTab.id)}
                active={active}
                adjacentActive={adjacentActive}
                onSwitch={selectTab}
                onClose={closeFileTab}
                onCloseOthers={closeOtherFileTabs}
                onCloseToRight={closeToRightOf}
                hasTabsToRight={hasTabsToRight}
                onPin={pinFileTab}
                dragRef={entry.ref}
                groupMove={groupMove}
                onMoveToGroup={moveWorkspaceTab}
              />
            ) : null
            const line = index > 0 && index === firstRegular
            if (index !== gapIndex) return line ? [sectionLine, item] : [item]
            if (!line) return [gap, item]
            return draggingGlobal
              ? [gap, sectionLine, item]
              : [sectionLine, gap, item]
          })}
          {gapIndex !== null && gapIndex >= displayedEntries.length && gap}
        </div>
      </div>
      {afterTabs ? (
        <div className="flex shrink-0 items-center py-1.5 pr-1 ws-strip-line">
          {afterTabs}
        </div>
      ) : null}
      {/* 窗口拖动区；手机没有窗口可拖，不额外占宽 */}
      <div
        data-berth-drag-region
        className={cn(
          "h-full flex-1 ws-strip-line",
          isMobile ? "min-w-0" : "min-w-10"
        )}
      />
      {leadingTabs == null && tabListMenu ? (
        <div className="flex shrink-0 items-center px-1 py-1.5 ws-strip-line">
          {tabListMenu}
        </div>
      ) : null}
      <TabStripActionsSlot pane={pane} />
      {trailing ? (
        <div className="flex shrink-0 items-center gap-0.5 py-1.5 pr-1.5 ws-strip-line">
          {trailing}
        </div>
      ) : null}
    </div>
  )
})

/**
 * tab 条上与 tab 并排的小按钮（全部标签、新建）：同高、同圆角、同悬停色。
 * 放按钮的容器用 `py-1.5`（与 tab 的 `pt-1.5` + `pb-1.5` 对称），按钮才落在 tab 内容的中线上。
 */
export const TAB_TOOLBAR_BUTTON =
  "flex h-6 min-w-6 shrink-0 items-center justify-center gap-0.5 rounded-md px-1 text-xs text-muted-foreground tabular-nums transition-colors hover:bg-foreground/10 hover:text-foreground"

/** 弹层能用的最大宽度：不超出碰撞边界。 */
export const PANE_POPOVER_FIT =
  "max-w-[var(--radix-popover-content-available-width)]"

/**
 * tab 条上的弹层只在所在分栏（split pane）内展开，不压到相邻工作区：
 * 触发按钮 ref 挂 `trackTrigger`，PopoverContent 展开 `content`。
 */
export function usePaneBoundary() {
  const [boundary, setBoundary] = useState<Element | null>(null)
  // 分栏容器挂载后不变：触发按钮挂上时取一次
  const trackTrigger = useCallback(
    (el: HTMLButtonElement | null) =>
      setBoundary(el?.closest("[data-split-pane]") ?? null),
    []
  )
  return {
    trackTrigger,
    content: {
      align: "start" as const,
      collisionBoundary: boundary,
      collisionPadding: 8,
    },
  }
}

/** 文件 tab 所在的目录（项目内相对路径）；不是文件的 tab 用它自己的说明。 */
export function tabListDetail(
  tab: Pick<FileWorkspaceTab, "title" | "description">,
  folders: Parameters<typeof getRelativeOrCleanPath>[1]
): string {
  const { relativePath } = getRelativeOrCleanPath(
    tab.description ?? "",
    folders
  )
  if (relativePath === tab.title) return ""
  return relativePath.endsWith(`/${tab.title}`)
    ? relativePath.slice(0, -tab.title.length - 1)
    : relativePath
}

// 只比对看得见的文字：value 是 tab 的内部键，不参与
const filterTabs = (_value: string, search: string, keywords?: string[]) =>
  defaultFilter((keywords ?? []).join(" "), search)

const revealRow = (row: HTMLDivElement | null) =>
  row?.scrollIntoView({ block: "nearest" })

interface TabListRowProps {
  entryKey: string
  active: boolean
  onSelect: () => void
  onClose: () => void
}

function TabListRow({
  entryKey,
  active,
  onSelect,
  onClose,
  icon,
  label,
  detail,
  trailing,
}: TabListRowProps & {
  icon: ReactNode
  label: string
  detail?: string
  trailing?: ReactNode
}) {
  const t = useTranslations("Folder.tabs")
  return (
    <CommandItem
      ref={active ? revealRow : undefined}
      value={entryKey}
      // 目录在前、在后各放一次标题：「文件名 目录」「目录 文件名」都搜得到
      keywords={detail ? [label, detail, label] : [label]}
      title={detail ? `${label}  —  ${detail}` : label}
      aria-current={active || undefined}
      onSelect={onSelect}
      className={cn(
        "group/row h-[1.75rem] rounded-md py-0 pr-1 text-[0.8125rem]",
        active
          ? "bg-primary/14 font-medium data-[selected=true]:bg-primary/20 dark:bg-primary/18"
          : "hover:bg-foreground/6"
      )}
    >
      {icon}
      <span className="max-w-[70%] shrink-0 truncate">{label}</span>
      {detail ? (
        <MiddleTruncate
          text={detail}
          className="ml-auto text-xs font-normal text-muted-foreground"
        />
      ) : null}
      {trailing ? <span className="ml-auto shrink-0">{trailing}</span> : null}
      <button
        type="button"
        tabIndex={-1}
        aria-label={`${t("close")} ${label}`}
        // 不抢搜索框的焦点，关完能接着搜、接着关
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation()
          onClose()
        }}
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 hover:bg-foreground/10 hover:text-foreground group-hover/row:opacity-100 [@media(hover:none)]:opacity-100",
          !detail && !trailing && "ml-auto"
        )}
      >
        <X className="size-3" />
      </button>
    </CommandItem>
  )
}

function PrimaryTabListRow({
  tab,
  ...row
}: TabListRowProps & { tab: TabItemData }) {
  const { label, icon, paneStatus } = usePrimaryTabFace(tab)
  return (
    <TabListRow
      {...row}
      icon={icon}
      label={label}
      trailing={paneStatus ? <SessionStatus dot={paneStatus} text /> : null}
    />
  )
}

const TAB_LIST_GROUPS = [
  "project",
  "browser",
  "todo",
  "thread",
  "expert",
  "devices",
  "plugin-page",
  "pinned",
] as const
type TabListGroup = (typeof TAB_LIST_GROUPS)[number]

/** 列表里的分类：项目自己的、手动固定的，其余全局标签按种类。 */
function tabListGroup({
  primaryTab,
  fileTab,
}: WorkspaceTabEntry): TabListGroup {
  if (primaryTab) return primaryTab.isPinned ? "pinned" : "project"
  if (!fileTab || fileTab.lifetime !== "global") return "project"
  if (!isBornGlobalTab(fileTab)) return "pinned"
  switch (fileTab.kind) {
    case "file":
      // 打开时就是全局的文件只有插件生成的只读预览
      return isVirtualPreviewPath(fileTab.path) ? "plugin-page" : "pinned"
    case "diff":
    case "rich-diff":
      return "pinned"
    case "expert-chat":
      return "thread"
    case "todo-calendar":
      return "todo"
    default:
      return fileTab.kind
  }
}

/** 所有打开的标签：按种类分组，可搜索、跳转、关闭。 */
export function TabListMenu({
  entries,
  activeKey,
  onSelect,
  onClose,
}: {
  entries: WorkspaceTabEntry[]
  activeKey: string | null
  onSelect: (ref: WorkspaceTabRef) => void
  onClose: (entry: WorkspaceTabEntry) => void
}) {
  const t = useTranslations("Folder.tabs")
  const [open, setOpen] = useState(false)
  const folders = useAppWorkspaceStore((state) => state.allFolders)
  const { activeFolder } = useActiveFolder()
  const { trackTrigger, content: paneContent } = usePaneBoundary()
  const renderRow = (entry: WorkspaceTabEntry) => {
    const row = {
      entryKey: entry.key,
      active: entry.key === activeKey,
      onSelect: () => {
        onSelect(entry.ref)
        setOpen(false)
      },
      onClose: () => onClose(entry),
    }
    if (entry.primaryTab)
      return (
        <PrimaryTabListRow key={entry.key} {...row} tab={entry.primaryTab} />
      )
    return entry.fileTab ? (
      <TabListRow
        key={entry.key}
        {...row}
        icon={<FileTabIcon tab={entry.fileTab} />}
        label={entry.fileTab.title}
        detail={tabListDetail(entry.fileTab, folders)}
      />
    ) : null
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          ref={trackTrigger}
          type="button"
          title={t("allTabs")}
          aria-label={t("allTabs")}
          className={TAB_TOOLBAR_BUTTON}
        >
          {entries.length}
          <ChevronDown className="size-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        {...paneContent}
        className={cn("w-96 p-0", PANE_POPOVER_FIT)}
        // 触屏不自动聚焦搜索框：键盘弹出会改变可视区高度，弹层跟着重新定位
        onOpenAutoFocus={(event) => {
          if (!window.matchMedia("(hover: none)").matches) return
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).focus()
        }}
      >
        {/* 选中项只跟键盘走：滚动时行从指针下经过，不逐行改高亮 */}
        <Command
          disablePointerSelection
          defaultValue={activeKey ?? undefined}
          filter={filterTabs}
        >
          <CommandInput placeholder={t("searchTabs")} className="h-9 py-2" />
          <CommandList className="scrollbar-thin max-h-[min(24rem,calc(var(--radix-popover-content-available-height,100vh)-3rem))] scroll-py-1 overscroll-contain p-1">
            <CommandEmpty>{t("noTabsFound")}</CommandEmpty>
            {TAB_LIST_GROUPS.map((group) => {
              const rows = entries.filter(
                (entry) => tabListGroup(entry) === group
              )
              if (rows.length === 0) return null
              return (
                <CommandGroup
                  key={group}
                  value={group}
                  heading={
                    group === "project" && activeFolder
                      ? projectName(activeFolder)
                      : t(`groups.${group}`)
                  }
                  className="p-0"
                >
                  {/* 同一组里终端在前、文件在后 */}
                  {rows.filter((entry) => entry.primaryTab).map(renderRow)}
                  {rows.filter((entry) => !entry.primaryTab).map(renderRow)}
                </CommandGroup>
              )
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
