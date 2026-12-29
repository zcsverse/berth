"use client"

import { memo, useEffect } from "react"
import {
  CalendarDays,
  CheckSquare,
  GitCompare,
  Globe,
  MessageSquare,
  Server,
  UserCog,
} from "lucide-react"
import { useTranslations } from "next-intl"
import type { FileWorkspaceTab } from "@/hooks/workspace/use-workspace-runtime"
import type { WorkspaceTabRef } from "@/lib/workspace/workspace-tab-placement"
import { cn } from "@/lib/utils"
import { getFileIconConfig } from "@/components/ai-elements/file-tree-icons"
import {
  isResourceFileTab,
  isTextFileTab,
} from "@/lib/files/file-workspace-tab"
import {
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu"
import { MemberAvatar } from "@/components/experts/member-avatar"
import { WorkspaceTabShell } from "@/components/tabs/workspace-tab-shell"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"

interface FileWorkspaceTabItemProps {
  tab: FileWorkspaceTab
  /** 同名文件来自不同成员时显示的成员名。 */
  member?: string
  active: boolean
  adjacentActive?: "before" | "after"
  onSwitch: (ref: WorkspaceTabRef) => void
  onClose: (tabId: string) => void
  onCloseOthers: (tabId: string) => void
  onCloseToRight: (ref: WorkspaceTabRef) => void
  hasTabsToRight?: boolean
  /** Toggle global (all-projects) status for this tab via the pin menu. */
  onPin: (tabId: string) => void
  /** Layout ref: drag across tab groups, and the argument of every callback. */
  dragRef: WorkspaceTabRef
  /** Tab-group move offered in the menu: split right, or back to the left group. */
  groupMove?: "files-split" | "files"
  onMoveToGroup: (ref: WorkspaceTabRef, pane: "files-split" | "files") => void
}

/** 阅读区 tab 的图标：tab 栏与「全部标签」列表同一份。 */
export function FileTabIcon({ tab }: { tab: FileWorkspaceTab }) {
  const fileConfig = getFileIconConfig(tab.title)
  const FileIcon = fileConfig.icon
  return tab.kind === "plugin-page" && tab.icon ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={tab.icon}
      alt=""
      className="h-3.5 w-3.5 shrink-0 rounded-xs object-contain"
    />
  ) : tab.kind === "devices" ? (
    <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  ) : tab.kind === "browser" ? (
    <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  ) : tab.kind === "todo" ? (
    <CheckSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  ) : tab.kind === "todo-calendar" ? (
    <CalendarDays className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  ) : tab.kind === "thread" ? (
    <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  ) : tab.kind === "expert-chat" ? (
    <MemberAvatar
      name={tab.expertId}
      className="size-3.5 text-muted-foreground"
    />
  ) : tab.kind === "expert" ? (
    <UserCog className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  ) : tab.kind === "diff" || tab.kind === "rich-diff" ? (
    <GitCompare className="h-3.5 w-3.5 shrink-0 text-orange-500 dark:text-orange-400" />
  ) : (
    <FileIcon className={cn("h-3.5 w-3.5 shrink-0", fileConfig.colorClass)} />
  )
}

export const FileWorkspaceTabItem = memo(function FileWorkspaceTabItem({
  tab,
  member,
  active,
  adjacentActive,
  onSwitch,
  onClose,
  onCloseOthers,
  onCloseToRight,
  hasTabsToRight = false,
  onPin,
  dragRef,
  groupMove,
  onMoveToGroup,
}: FileWorkspaceTabItemProps) {
  const t = useTranslations("Folder.tabs")
  const tFile = useTranslations("Folder.fileWorkspace")
  const isDirty =
    (isTextFileTab(tab) || isResourceFileTab(tab)) && Boolean(tab.isDirty)
  const isMissing = tab.kind === "file" && Boolean(tab.missingOnDisk)
  const isGlobal = tab.lifetime === "global"
  const unseen = useWorkspaceFileStore((state) =>
    state.unseenFileTabIds.has(tab.id)
  )
  // 激活一次即算看过。
  useEffect(() => {
    if (active && unseen)
      useWorkspaceFileStore.getState().setFileTabUnseen(tab.id, false)
  }, [active, unseen, tab.id])

  const labelText = `${tab.title}${member ? ` · ${member}` : ""}${isDirty ? " *" : ""}`

  return (
    <WorkspaceTabShell
      dragRef={dragRef}
      dataAttributes={{ "data-file-tab-id": tab.id }}
      active={active}
      adjacentActive={adjacentActive}
      status={unseen ? "new" : null}
      pinnedLabel={isGlobal && tab.pinnedByUser ? t("pinGlobal") : undefined}
      icon={<FileTabIcon tab={tab} />}
      label={
        isMissing ? (
          <span className="line-through opacity-70">{labelText}</span>
        ) : (
          labelText
        )
      }
      title={tab.description ?? tab.title}
      closeLabel={tFile("closeFileTab")}
      onSelect={() => onSwitch(dragRef)}
      onClose={() => onClose(tab.id)}
      menu={
        <>
          <ContextMenuItem onSelect={() => onClose(tab.id)}>
            {tFile("close")}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => onCloseOthers(tab.id)}>
            {tFile("closeOthers")}
          </ContextMenuItem>
          <ContextMenuItem
            onSelect={() => onCloseToRight(dragRef)}
            disabled={!hasTabsToRight}
          >
            {t("closeToRight")}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => onPin(tab.id)}>
            {isGlobal ? t("unpinGlobal") : t("pinGlobal")}
          </ContextMenuItem>
          {groupMove && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                onSelect={() => onMoveToGroup(dragRef, groupMove)}
              >
                {groupMove === "files-split"
                  ? t("splitRight")
                  : t("moveToLeftGroup")}
              </ContextMenuItem>
            </>
          )}
        </>
      }
    />
  )
})
