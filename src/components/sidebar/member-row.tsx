"use client"

import type { ComponentProps, ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowRightLeft,
  Copy,
  ExternalLink,
  FileDiff,
  House,
  LogOut,
  PencilLine,
  SquareTerminal,
  Trash2,
} from "lucide-react"
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu"
import { SidebarRow } from "./project-row-face"
import { SessionRows } from "./session-row"
import type { SidebarSession } from "./sidebar-sessions"

/** 「移到项目」的候选。 */
export interface MoveTarget {
  projectId: number
  name: string
}

/** 成员行的操作；不给的项不出现（主成员不能删 / 改名 / 移出，失效项只有「清理」）。 */
export interface MemberActions {
  onSetMain?: () => void
  /** 改挂到别的项目：`targets` 为空时不出现。 */
  onMove?: (projectId: number) => void
  moveTargets?: readonly MoveTarget[]
  /** 移出项目：不删目录。 */
  onDetach?: () => void
  onReveal?: () => void
  onCopyPath?: () => void
  onOpenTerminal?: () => void
  onViewChanges?: () => void
  onRename?: () => void
  onDelete?: () => void
  /** 失效成员：只给这一项。 */
  onPrune?: () => void
}

/** 一个成员在行上要用的：成员行与「只有一个成员的项目」行共用。 */
export interface MemberModel {
  folderId: number
  name: string
  path: string
  branch: string | null
  worktree: boolean
  selected: boolean
  stale: boolean
  sessions: readonly SidebarSession[]
  onSelect: () => void
  actions: MemberActions
  /** 菜单里追加的项（对方成员的复制路径 / 粘贴）。 */
  menuExtra?: ReactNode
  /** 放下文件即传过去（对方成员）。 */
  drop?: Partial<ComponentProps<"button">>
}

/** 成员的菜单项。 */
export function MemberMenuItems({
  actions,
  menuExtra,
}: Pick<MemberModel, "actions" | "menuExtra">) {
  const t = useTranslations("ProjectMembers")
  const tSidebar = useTranslations("Folder.sidebar")
  const tFileTree = useTranslations("Folder.fileTreeTab")
  return (
    <>
      {actions.onReveal ? (
        <ContextMenuItem onSelect={actions.onReveal}>
          <ExternalLink className="h-4 w-4" />
          {tFileTree("openInFileManager")}
        </ContextMenuItem>
      ) : null}
      {actions.onCopyPath ? (
        <ContextMenuItem onSelect={actions.onCopyPath}>
          <Copy className="h-4 w-4" />
          {tFileTree("copyPath")}
        </ContextMenuItem>
      ) : null}
      {menuExtra}
      {actions.onOpenTerminal ? (
        <ContextMenuItem onSelect={actions.onOpenTerminal}>
          <SquareTerminal className="h-4 w-4" />
          {t("terminalHere")}
        </ContextMenuItem>
      ) : null}
      {actions.onViewChanges ? (
        <ContextMenuItem onSelect={actions.onViewChanges}>
          <FileDiff className="h-4 w-4" />
          {t("viewChanges")}
        </ContextMenuItem>
      ) : null}
      {actions.onSetMain ? (
        <ContextMenuItem onSelect={actions.onSetMain}>
          <House className="h-4 w-4" />
          {t("setMain")}
        </ContextMenuItem>
      ) : null}
      {actions.onMove && actions.moveTargets?.length ? (
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <ArrowRightLeft className="h-4 w-4" />
            {t("moveTo")}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {actions.moveTargets.map((target) => (
              <ContextMenuItem
                key={target.projectId}
                onSelect={() => actions.onMove?.(target.projectId)}
              >
                {target.name}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
      ) : null}
      {actions.onRename ? (
        <ContextMenuItem onSelect={actions.onRename}>
          <PencilLine className="h-4 w-4" />
          {tSidebar("folderHeaderMenu.renameWorktree")}
        </ContextMenuItem>
      ) : null}
      {actions.onDetach || actions.onDelete ? <ContextMenuSeparator /> : null}
      {actions.onDetach ? (
        <ContextMenuItem onSelect={actions.onDetach}>
          <LogOut className="h-4 w-4" />
          {t("detach")}
        </ContextMenuItem>
      ) : null}
      {actions.onDelete ? (
        <ContextMenuItem variant="destructive" onSelect={actions.onDelete}>
          <Trash2 className="h-4 w-4" />
          {tSidebar("folderHeaderMenu.deleteWorktree")}
        </ContextMenuItem>
      ) : null}
    </>
  )
}

/** 成员行的悬停提示：路径、分支、未提交改动数。 */
export function useMemberTitle() {
  const t = useTranslations("ProjectMembers")
  return (member: MemberModel, changes?: number) =>
    [
      member.path,
      member.stale ? t("staleHint") : member.branch,
      !member.stale && changes ? t("changes", { count: changes }) : null,
    ]
      .filter(Boolean)
      .join("\n")
}

/** 项目展开后的一行成员：名称、灰色分支（与目录名不同才显示），下面每个会话一行；失效成员只能清理。 */
export function MemberRow({
  member,
  changes,
  onOpenSession,
}: {
  member: MemberModel
  /** 未提交改动数，只进悬停提示。 */
  changes?: number
  onOpenSession: (session: SidebarSession) => void
}) {
  const t = useTranslations("ProjectMembers")
  const titleOf = useMemberTitle()
  const { stale, drop } = member
  return (
    <>
      <SidebarRow
        level={1}
        kind={member.worktree ? "worktree" : "main"}
        name={member.name}
        branch={member.branch}
        title={titleOf(member, changes)}
        selected={member.selected}
        sessions={[]}
        onOpenSession={onOpenSession}
        onSelect={stale ? undefined : member.onSelect}
        className={stale ? "cursor-default opacity-60" : undefined}
        buttonProps={{
          "data-folder-id": member.folderId,
          ...drop,
          ...(stale ? { className: "cursor-default line-through" } : {}),
        }}
        actions={
          stale ? (
            <button
              type="button"
              onClick={member.actions.onPrune}
              className="h-5 rounded px-1.5 text-xs text-muted-foreground outline-none hover:bg-sidebar-foreground/10 hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t("prune")}
            </button>
          ) : undefined
        }
        menu={
          stale ? undefined : (
            <MemberMenuItems
              actions={member.actions}
              menuExtra={member.menuExtra}
            />
          )
        }
      />
      <SessionRows
        sessions={member.sessions}
        level={2}
        onOpen={onOpenSession}
      />
    </>
  )
}
