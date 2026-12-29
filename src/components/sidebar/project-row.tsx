"use client"

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { PencilLine, Pin, Plus, XCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { DeviceStatus } from "@/components/devices/devices"
import { RowAction } from "@/components/ui/list-row"
import { SidebarRow } from "./project-row-face"
import { MemberMenuItems, useMemberTitle, type MemberModel } from "./member-row"
import type { SidebarSession } from "./sidebar-sessions"
import { isImeKey } from "@/lib/utils"

/** 对方项目在行上要用的：所在设备与它的在线状态。 */
export interface RowDevice {
  id: number
  name: string
  state: DeviceStatus
}

export interface ProjectRowProps {
  /** 主成员 id：项目的名称、置顶记在它的项目记录上。 */
  folderId: number
  folderName: string
  pinned: boolean
  /** 收起且当前成员在里面：整行高亮。 */
  selected: boolean
  /** 当前成员在这个项目里：名称加重。 */
  current: boolean
  /** 已展开成员；只有一个成员的项目不展开。 */
  expanded: boolean
  /** 对方设备的项目；本机为 null（对方的项目不能置顶、改名、移出）。 */
  device: RowDevice | null
  sessions: readonly SidebarSession[]
  onOpenSession: (session: SidebarSession) => void
  /** 只有一个成员的项目：成员并进这一行，点击即选中它，菜单带上成员的操作。 */
  member?: MemberModel
  /** `member` 的未提交改动数，只进悬停提示。 */
  changes?: number
  /** 收起时右侧写的项目数。 */
  note?: string
  /** 往这个空间里加项目。 */
  onAddProject: (folderId: number) => void
  onClick: () => void
  onRemoveFromWorkspace: (folderId: number) => void
  onRename: (folderId: number, name: string) => void
  onSetPinned: (folderId: number, pinned: boolean) => void
}

/**
 * 项目行：项目只是成员的分组，没有自己的目录；多个成员时点击展开 / 收起，
 * 菜单只有置顶、重命名、移出。只有一个成员时这一行就是那个成员。
 */
export function ProjectRow({
  folderId,
  folderName,
  pinned,
  selected,
  current,
  expanded,
  device,
  sessions,
  onOpenSession,
  member,
  changes,
  note,
  onAddProject,
  onClick,
  onRemoveFromWorkspace,
  onRename,
  onSetPinned,
}: ProjectRowProps) {
  const t = useTranslations("Folder.sidebar")
  const titleOf = useMemberTitle()

  // 重命名对话框与菜单平级，菜单选中关闭后它还在。初值是当前项目名。
  const [renameOpen, setRenameOpen] = useState(false)
  const [nameValue, setNameValue] = useState("")
  const openRenameDialog = useCallback(() => {
    setNameValue(folderName)
    setRenameOpen(true)
  }, [folderName])
  const trimmed = nameValue.trim()
  const confirmRename = useCallback(() => {
    if (!trimmed) return
    onRename(folderId, trimmed)
    setRenameOpen(false)
  }, [trimmed, folderId, onRename])

  const memberItems = member ? (
    <MemberMenuItems actions={member.actions} menuExtra={member.menuExtra} />
  ) : null
  return (
    <>
      <SidebarRow
        level={0}
        kind="project"
        name={folderName}
        title={
          member ? `${folderName}\n${titleOf(member, changes)}` : folderName
        }
        selected={selected}
        strong={current}
        pinned={pinned}
        expanded={member ? undefined : expanded}
        sessions={expanded ? [] : sessions}
        note={expanded ? undefined : note}
        onOpenSession={onOpenSession}
        onSelect={onClick}
        actions={
          device == null || device.state === "online" ? (
            <RowAction
              icon={Plus}
              label={t("addProject")}
              onClick={() => onAddProject(folderId)}
            />
          ) : undefined
        }
        disabled={device != null && device.state !== "online"}
        className={device?.state === "offline" ? "opacity-60" : undefined}
        buttonProps={{
          "data-project-id": folderId,
          ...(member ? { "data-folder-id": member.folderId } : {}),
          ...member?.drop,
        }}
        menu={
          device ? (
            memberItems
          ) : (
            <>
              {memberItems}
              {memberItems ? <ContextMenuSeparator /> : null}
              <ContextMenuItem onSelect={() => onSetPinned(folderId, !pinned)}>
                <Pin className="h-4 w-4" />
                {pinned
                  ? t("folderHeaderMenu.unpinProject")
                  : t("folderHeaderMenu.pinProject")}
              </ContextMenuItem>
              <ContextMenuItem onSelect={openRenameDialog}>
                <PencilLine className="h-4 w-4" />
                {t("folderHeaderMenu.renameProject")}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem
                variant="destructive"
                onSelect={() => onRemoveFromWorkspace(folderId)}
              >
                <XCircle className="h-4 w-4" />
                {t("folderHeaderMenu.removeFromWorkspace")}
              </ContextMenuItem>
            </>
          )
        }
      />

      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("folderHeaderMenu.renameProjectTitle")}
            </DialogTitle>
          </DialogHeader>
          <Input
            value={nameValue}
            onChange={(e) => setNameValue(e.target.value)}
            onKeyDown={(e) => {
              if (isImeKey(e)) return
              if (e.key === "Enter") confirmRename()
            }}
            placeholder={t("folderHeaderMenu.renameProjectPlaceholder")}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameOpen(false)}>
              {t("folderHeaderMenu.setAliasCancel")}
            </Button>
            <Button onClick={confirmRename} disabled={!trimmed}>
              {t("folderHeaderMenu.setAliasSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
