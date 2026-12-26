"use client"

import { useTranslations } from "next-intl"
import { ContextMenuItem } from "@/components/ui/context-menu"
import { copyPathToClipboard } from "@/components/layout/file-tree/file-tree-node"
import { isDesktop } from "@/lib/platform"
import type { FolderDetail } from "@/lib/types"
import {
  useAppWorkspaceStore,
  type MemberFlags,
} from "@/stores/app-workspace-store"
import { isMainMember, mainFolderId } from "@/lib/workspace/projects"
import { MemberRow, type MemberModel, type MoveTarget } from "./member-row"
import { useMemberChanges } from "./use-member-changes"
import { UntrackedCheckouts } from "./untracked-checkouts"
import type { ProjectListRow } from "./sidebar-rows"
import { SessionRows } from "./session-row"
import { splitSessions, type SidebarSession } from "./sidebar-sessions"
import { ProjectRow, type ProjectRowProps, type RowDevice } from "./project-row"
import { DeviceProjectMenuItems, useDeviceDrop } from "./device-projects"

export type MemberFolder = Pick<
  FolderDetail,
  "id" | "name" | "path" | "git_branch" | "project"
>

/** 成员行上的操作，按成员 id 调。 */
export interface MemberHandlers {
  onSelect: (folderId: number) => void
  /** 在系统文件管理器里显示（本机、桌面端）。 */
  onReveal: (folderId: number) => void
  onOpenSession: (session: SidebarSession) => void
  onOpenTerminal: (folder: MemberFolder) => void
  onViewChanges: (folderId: number) => void
  onRename: (folderId: number) => void
  onDelete: (folderId: number) => void
  onPrune: (folderId: number) => void
  onSetMain: (folderId: number) => void
  onMove: (folderId: number, projectId: number) => void
  /** 移出项目（不删目录）。 */
  onDetach: (folderId: number) => void
  /** 加入了 git 发现的检出：重读这个项目的成员。 */
  onJoined: (mainFolderId: number) => void
}

interface MembersProps {
  row: ProjectListRow<SidebarSession>
  /** 对方设备的项目；本机为 null。 */
  device: RowDevice | null
  /** 本机的其他项目（「移到项目」）。 */
  moveTargets: readonly MoveTarget[]
  folderOf: (folderId: number) => MemberFolder | undefined
  activeFolderId: number | null
  visible: boolean
  handlers: MemberHandlers
}

/**
 * 成员在行上的样子与能做的事。对方设备的项目：改动、改名、删除都在对方，这里只给开终端、复制路径、粘贴。
 */
function useMemberModel({
  device,
  moveTargets,
  activeFolderId,
  handlers,
}: Pick<
  MembersProps,
  "device" | "moveTargets" | "activeFolderId" | "handlers"
>) {
  const tFileTree = useTranslations("Folder.fileTreeTab")
  const deviceDrop = useDeviceDrop(device?.id ?? 0, device?.state === "online")
  return (
    folder: MemberFolder,
    sessions: readonly SidebarSession[],
    stale = false
  ): MemberModel => {
    const { id, path } = folder
    const main = isMainMember(folder)
    return {
      folderId: id,
      name: folder.name,
      path,
      branch: folder.git_branch,
      worktree: !main,
      selected: id === activeFolderId,
      stale,
      sessions,
      onSelect: () => handlers.onSelect(id),
      drop: device ? deviceDrop(path) : undefined,
      menuExtra: device ? (
        <DeviceProjectMenuItems
          deviceId={device.id}
          path={path}
          Item={ContextMenuItem}
        />
      ) : null,
      actions: stale
        ? { onPrune: () => handlers.onPrune(id) }
        : {
            onOpenTerminal: () => handlers.onOpenTerminal(folder),
            ...(device
              ? {}
              : {
                  ...(isDesktop()
                    ? { onReveal: () => handlers.onReveal(id) }
                    : {}),
                  onCopyPath: () =>
                    void copyPathToClipboard(
                      path,
                      tFileTree("toasts.copyPathFailed")
                    ),
                  onViewChanges: () => handlers.onViewChanges(id),
                  onMove: (projectId: number) => handlers.onMove(id, projectId),
                  moveTargets,
                  ...(main
                    ? {}
                    : {
                        onSetMain: () => handlers.onSetMain(id),
                        onDetach: () => handlers.onDetach(id),
                        onRename: () => handlers.onRename(id),
                        onDelete: () => handlers.onDelete(id),
                      }),
                }),
          },
    }
  }
}

/**
 * 当前项目展开后的成员：检出（主成员在前，临时 worktree 也平铺）、未加入的检出提示。
 * 失效成员只给「清理」；改动数只给看得见的成员读。路径操作（打开 / 复制 / 拖入）都在成员上，项目没有目录。
 */
export function ProjectMembers({
  flags,
  ...props
}: MembersProps & { flags: ReadonlyMap<number, MemberFlags> }) {
  const { row, folderOf, activeFolderId, visible, handlers } = props
  const memberModel = useMemberModel(props)
  const staleMembers = useAppWorkspaceStore((s) => s.staleMembers)
  const members = [
    ...row.members.flatMap((slot) => {
      const folder = folderOf(slot.folderId)
      return folder
        ? [
            {
              folder,
              sessions: slot.sessions,
              stale: flags.get(folder.id)?.stale ?? false,
            },
          ]
        : []
    }),
    // 目录已不在的失效成员不在 folder 列表里，排在最后，只给「清理」。
    ...staleMembers
      .filter(
        (folder) =>
          mainFolderId(folder) === row.mainId &&
          !row.members.some((slot) => slot.folderId === folder.id)
      )
      .map((folder) => ({ folder, sessions: [], stale: true })),
  ]
  const current = members.find(({ folder }) => folder.id === activeFolderId)
  const local = row.device === 0
  const changes = useMemberChanges(
    current && !current.stale ? current.folder : null,
    members
      .filter(({ folder, stale }) => folder !== current?.folder && !stale)
      .map(({ folder }) => folder),
    visible && local
  )

  return (
    // 竖线对着空间行的箭头，标出哪些项目在这个空间里
    <div className="relative before:absolute before:inset-y-0.5 before:left-[0.85rem] before:w-px before:bg-sidebar-foreground/12">
      {members.map(({ folder, sessions, stale }) => (
        <MemberRow
          key={folder.id}
          member={memberModel(folder, sessions, stale)}
          changes={changes.get(folder.id)}
          onOpenSession={handlers.onOpenSession}
        />
      ))}
      {local ? (
        <UntrackedCheckouts
          folderId={row.mainId}
          visible={visible}
          onJoined={() => handlers.onJoined(row.mainId)}
        />
      ) : null}
    </div>
  )
}

const NO_OTHERS: readonly MemberFolder[] = []

/**
 * 只有一个成员的项目：成员并进项目行，不再重复一条同名子行；点击选中这个成员
 * （`onPick` 另有去向时用它），菜单两份合一。它是当前项目时，下面仍列出未加入的检出。
 */
export function SingleMemberProject({
  project,
  folder,
  onPick,
  ...props
}: MembersProps & {
  project: Pick<
    ProjectRowProps,
    | "folderId"
    | "folderName"
    | "pinned"
    | "onAddProject"
    | "onRemoveFromWorkspace"
    | "onRename"
    | "onSetPinned"
  >
  folder: MemberFolder
  onPick?: () => void
}) {
  const { row, device, activeFolderId, visible, handlers } = props
  const member = useMemberModel(props)(folder, row.sessions)
  const current = folder.id === activeFolderId
  // 当前项目列出全部会话，其他项目只列有动静的；搜索结果里不列
  const { listed, rest } = onPick
    ? { listed: [], rest: row.sessions }
    : splitSessions(row.sessions, current)
  const readChanges = visible && row.device === 0 && current
  const changes = useMemberChanges(folder, NO_OTHERS, readChanges)
  return (
    <>
      <ProjectRow
        {...project}
        device={device}
        selected={current}
        current={current}
        expanded={false}
        sessions={rest}
        onOpenSession={handlers.onOpenSession}
        member={member}
        changes={readChanges ? changes.get(folder.id) : undefined}
        onClick={onPick ?? member.onSelect}
      />
      <SessionRows
        sessions={listed}
        level={1}
        onOpen={handlers.onOpenSession}
      />
      {row.device === 0 && current ? (
        <UntrackedCheckouts
          folderId={row.mainId}
          visible={visible}
          onJoined={() => handlers.onJoined(row.mainId)}
        />
      ) : null}
    </>
  )
}
