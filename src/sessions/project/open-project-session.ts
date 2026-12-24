"use client"

import { useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import { useAgentProfiles } from "@/hooks/use-agent-profiles"
import { resolveProjectAgentSession } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import type { LaunchbarConfig } from "@/components/launchbar/types"
import { deviceOf } from "@/lib/transport/device"
import { launchbar } from "@/lib/transport/launchbar"
import { useStatusBarLaunchStore } from "@/stores/agent-launch-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore } from "@/stores/tab-store"

export const trimSlash = (path: string) => path.replace(/[\\/]+$/, "")

/**
 * 目录对应的成员 id：还没登记的 worktree 先现读一次项目成员（自动登记）；
 * 仍不在项目里（如 worktree 已删）就归当前成员。
 */
async function folderIdFor(path: string, sourceFolderId: number) {
  const find = () =>
    useAppWorkspaceStore
      .getState()
      .allFolders.find((item) => trimSlash(item.path) === trimSlash(path))
  const hit = find()
  if (hit) return hit.id
  await useAppWorkspaceStore.getState().refreshProjectMembers(sourceFolderId)
  return find()?.id ?? sourceFolderId
}

/** 插件启动栏声明了会话项（`optionsFrom: "projectSessions"`）才能继续会话。 */
async function canContinueSession(agent: string, device: number) {
  const response = await launchbar({ type: "load", agent }, device)
  if (response.type !== "file") return false
  const config = response.file.config as LaunchbarConfig | null
  return (
    Array.isArray(config?.items) &&
    config.items.some((item) => item.optionsFrom === "projectSessions")
  )
}

/**
 * 按工具 id + 会话 id 继续项目里的 Agent 会话：切到会话目录所属的项目，打开启动栏并选好这个会话；失败时弹提示。
 * 给了 `onUnavailable` 时继续不了（原会话已被清理、插件没声明等）改调它，不弹提示。
 */
export function useOpenProjectSession(sourceFolderId: number) {
  const t = useTranslations("Folder.sessionsView")
  // 会话是那台设备上的 Agent 写的：工具 id → projectType、启动栏都按那台的认。
  const device = deviceOf(sourceFolderId)
  const { agents } = useAgentProfiles(device)
  return async (
    session: {
      agent: string
      sessionId: string
      cwd: string
      title?: string | null
    },
    onUnavailable?: () => void
  ) => {
    const projectType = agents.find((a) => a.id === session.agent)?.projectType
    try {
      if (!projectType || !(await canContinueSession(session.agent, device))) {
        if (onUnavailable) onUnavailable()
        else toast(t("cannotOpenAgent"))
        return
      }
      const result = await resolveProjectAgentSession({
        folderId: await folderIdFor(session.cwd, sourceFolderId),
        agentType: projectType,
        externalId: session.sessionId,
      })
      const conversation = result.conversation
      if (result.deleted || !result.sourceAvailable || !conversation) {
        if (onUnavailable) onUnavailable()
        else toast.error(t("sourceUnavailable"))
        return
      }
      // 终端按项目归属显示：会话在别的群目录时先切到那个项目，再在它的目录里启动。
      const target = conversation.folder_id
      if (target !== useAppWorkspaceStore.getState().activeFolderId)
        useTabStore.getState().activateFolderWorkspace(target)
      useStatusBarLaunchStore.getState().openLaunchShelf(session.agent, {
        folderId: target,
        workingDirectory:
          useAppWorkspaceStore
            .getState()
            .allFolders.find((folder) => folder.id === target)?.path ??
          session.cwd,
        session: {
          id: session.sessionId,
          title: conversation.title ?? session.title ?? null,
        },
      })
    } catch (error) {
      if (onUnavailable) onUnavailable()
      else toast.error(t("openFailed", { error: toErrorMessage(error) }))
    }
  }
}
