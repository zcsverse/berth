"use client"

import { useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import { useAgentProfiles } from "@/hooks/use-agent-profiles"
import { useWorkspaceRuntimeDependencies } from "@/hooks/workspace/use-workspace-runtime"
import { resolveProjectAgentSession } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { deviceOf } from "@/lib/transport/device"
import { workspaceRuntime } from "@/lib/workspace/workspace-runtime"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore } from "@/stores/tab-store"

export const trimSlash = (path: string) => path.replace(/[\\/]+$/, "")

/**
 * 目录对应的成员 id：还没登记的 worktree 先现读一次项目成员（自动登记）；
 * 仍不在项目里（如 worktree 已删）就归当前成员。
 */
export async function folderIdFor(path: string, sourceFolderId: number) {
  const find = () =>
    useAppWorkspaceStore
      .getState()
      .allFolders.find((item) => trimSlash(item.path) === trimSlash(path))
  const hit = find()
  if (hit) return hit.id
  await useAppWorkspaceStore.getState().refreshProjectMembers(sourceFolderId)
  return find()?.id ?? sourceFolderId
}

/**
 * 按工具 id + 会话 id 打开项目里的 Agent 会话（tab 放在会话目录所属的项目里）；失败时弹提示。
 * 给了 `onUnavailable` 时打不开（原会话已被清理等）改调它，不弹提示。
 */
export function useOpenProjectSession(sourceFolderId: number) {
  const t = useTranslations("Folder.sessionsView")
  // 会话是那台设备上的 Agent 写的：工具 id → projectType 按那台的 profile 认。
  const { agents } = useAgentProfiles(deviceOf(sourceFolderId))
  const workspaceDeps = useWorkspaceRuntimeDependencies()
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
    if (!projectType) {
      if (onUnavailable) onUnavailable()
      else toast(t("cannotOpenAgent"))
      return
    }
    try {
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
      // 会话 tab 按项目归属显示：会话在别的群目录时先切到那个项目，再在它的范围里打开。
      const target = conversation.folder_id
      if (target !== useAppWorkspaceStore.getState().activeFolderId)
        useTabStore.getState().activateFolderWorkspace(target)
      workspaceRuntime.openTranscriptTab(
        {
          folderId: target,
          conversationId: conversation.id,
          agentType: conversation.agent_type,
          title: conversation.title ?? session.title ?? session.sessionId,
        },
        {
          ...workspaceDeps,
          scope: target,
          folders: useAppWorkspaceStore.getState().allFolders,
        }
      )
    } catch (error) {
      if (onUnavailable) onUnavailable()
      else toast.error(t("openFailed", { error: toErrorMessage(error) }))
    }
  }
}
