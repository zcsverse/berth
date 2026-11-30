"use client"

import { RefreshCw } from "lucide-react"
import { useTranslations } from "next-intl"
import { AuxPanelNoFolderEmpty } from "@/components/layout/aux-panel/aux-panel-no-folder-empty"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
} from "@/components/layout/sidebar/sidebar-header"
import { GitFileTree } from "@/components/layout/git/git-file-tree"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useWorkspaceStateStore } from "@/hooks/workspace/use-workspace-state-store"

/**
 * 工作区变更：文件树（点文件在中心区看 diff）。
 * 数据取自工作区状态流（与文件面板共用同一份监视，`.git` 的 HEAD / index 变化也会推送），不另行轮询。
 */
export function GitChangesTab() {
  const t = useTranslations("Folder.gitChangesTab")
  const tCommon = useTranslations("Folder.common")
  const { activeFolder: folder } = useActiveFolder()
  const { openWorkingTreeDiff, openFilePreview } = useWorkspaceRuntimeActions()
  const { git, health, seq, requestResync } = useWorkspaceStateStore(
    folder?.path ?? null
  )
  const loading = health === "resyncing"
  if (!folder) return <AuxPanelNoFolderEmpty />

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SidebarHeaderActions>
        <SidebarHeaderButton
          icon={RefreshCw}
          label={tCommon("refresh")}
          onClick={() => void requestResync("manual_refresh")}
          disabled={loading}
        />
      </SidebarHeaderActions>
      {git.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {loading && seq === 0 ? tCommon("loading") : t("noChanges")}
        </p>
      ) : (
        <ScrollArea className="min-h-0 flex-1 p-2">
          <GitFileTree
            files={git}
            folderName={folder.name}
            className="max-h-none overflow-visible border-0"
            defaultCollapsed
            onOpenDiff={(path) =>
              void openWorkingTreeDiff(path, { folderId: folder.id })
            }
            onOpenFilePreview={(path) => void openFilePreview(path)}
          />
        </ScrollArea>
      )}
    </div>
  )
}
