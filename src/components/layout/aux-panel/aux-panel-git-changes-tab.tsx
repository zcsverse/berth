"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronRight,
  GitCompare,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { AuxPanelNoFolderEmpty } from "@/components/layout/aux-panel/aux-panel-no-folder-empty"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
} from "@/components/layout/sidebar/sidebar-header"
import { GitFileTree } from "@/components/layout/git/git-file-tree"
import {
  LIST_ROW_ACTIONS,
  LIST_ROW_MAIN,
  LIST_ROW_STATUS,
  listRowClass,
  listRowIndent,
  MiddleTruncate,
  RowAction,
} from "@/components/ui/list-row"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useWorkspaceStateStore } from "@/hooks/workspace/use-workspace-state-store"
import {
  gitCheckpointCreate,
  gitCheckpointDelete,
  gitCheckpointList,
  gitCheckpointRestore,
} from "@/lib/api"
import type { GitCheckpoint } from "@/lib/types"
import { cn } from "@/lib/utils"

function formatCheckpointTime(ms: number): string {
  if (!ms) return ""
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, "0")
  const mm = String(date.getMinutes()).padStart(2, "0")
  const ss = String(date.getSeconds()).padStart(2, "0")
  return `${hh}:${mm}:${ss}`
}

/**
 * 工作区变更：文件树（点文件在中心区看 diff）+ 轻量 Git Checkpoint（命名保存、对比与回滚）。
 * 数据取自工作区状态流（与文件面板共用同一份监视，`.git` 的 HEAD / index 变化也会推送），不另行轮询。
 */
export function GitChangesTab() {
  const t = useTranslations("Folder.gitChangesTab")
  const tCommon = useTranslations("Folder.common")
  const { activeFolder: folder } = useActiveFolder()
  const { openWorkingTreeDiff, openBranchDiff, openFilePreview } =
    useWorkspaceRuntimeActions()
  const { git, health, seq, requestResync } = useWorkspaceStateStore(
    folder?.path ?? null
  )
  const loading = health === "resyncing"

  const [checkpoints, setCheckpoints] = useState<GitCheckpoint[]>([])
  const [checkpointsOpen, setCheckpointsOpen] = useState(true)
  const [checkpointBusy, setCheckpointBusy] = useState(false)
  const [creatingCheckpoint, setCreatingCheckpoint] = useState(false)
  const [checkpointLabel, setCheckpointLabel] = useState("")
  const labelInputRef = useRef<HTMLInputElement | null>(null)

  const folderPath = folder?.path ?? null

  const refreshCheckpoints = useCallback(async () => {
    if (!folderPath) {
      setCheckpoints([])
      return
    }
    try {
      const items = await gitCheckpointList(folderPath, 30)
      setCheckpoints(items)
    } catch {
      setCheckpoints([])
    }
  }, [folderPath])

  useEffect(() => {
    void refreshCheckpoints()
  }, [refreshCheckpoints])

  useEffect(() => {
    if (creatingCheckpoint) {
      labelInputRef.current?.focus()
    }
  }, [creatingCheckpoint])

  const handleSubmitCheckpoint = useCallback(async () => {
    if (!folderPath || checkpointBusy) return
    setCheckpointBusy(true)
    try {
      const trimmed = checkpointLabel.trim()
      await gitCheckpointCreate(folderPath, trimmed || undefined)
      setCheckpointLabel("")
      setCreatingCheckpoint(false)
      setCheckpointsOpen(true)
      await refreshCheckpoints()
    } finally {
      setCheckpointBusy(false)
    }
  }, [folderPath, checkpointBusy, checkpointLabel, refreshCheckpoints])

  const handleRestoreCheckpoint = useCallback(
    async (id: string) => {
      if (!folderPath || checkpointBusy) return
      setCheckpointBusy(true)
      try {
        await gitCheckpointRestore(folderPath, id)
        await Promise.all([
          refreshCheckpoints(),
          requestResync("manual_refresh"),
        ])
      } finally {
        setCheckpointBusy(false)
      }
    },
    [folderPath, checkpointBusy, refreshCheckpoints, requestResync]
  )

  const handleDeleteCheckpoint = useCallback(
    async (id: string) => {
      if (!folderPath || checkpointBusy) return
      setCheckpointBusy(true)
      try {
        await gitCheckpointDelete(folderPath, id)
        await refreshCheckpoints()
      } finally {
        setCheckpointBusy(false)
      }
    },
    [folderPath, checkpointBusy, refreshCheckpoints]
  )

  if (!folder) return <AuxPanelNoFolderEmpty />

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SidebarHeaderActions>
        <SidebarHeaderButton
          icon={BookmarkPlus}
          label={t("saveCheckpoint")}
          onClick={() => setCreatingCheckpoint((open) => !open)}
          disabled={checkpointBusy}
        />
        <SidebarHeaderButton
          icon={RefreshCw}
          label={tCommon("refresh")}
          onClick={() => {
            void requestResync("manual_refresh")
            void refreshCheckpoints()
          }}
          disabled={loading}
        />
      </SidebarHeaderActions>
      {creatingCheckpoint && (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void handleSubmitCheckpoint()
          }}
          className="flex items-center gap-1 border-b border-border/60 px-2 py-1.5"
        >
          <input
            ref={labelInputRef}
            type="text"
            value={checkpointLabel}
            onChange={(event) => setCheckpointLabel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setCreatingCheckpoint(false)
                setCheckpointLabel("")
              }
            }}
            placeholder={t("checkpointLabelPlaceholder")}
            disabled={checkpointBusy}
            className="h-7 min-w-0 flex-1 rounded border border-input bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
          />
          <button
            type="submit"
            title={t("saveCheckpoint")}
            aria-label={t("saveCheckpoint")}
            disabled={checkpointBusy}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-input bg-background text-foreground hover:bg-accent disabled:opacity-40"
          >
            <Check className="h-3.5 w-3.5" />
          </button>
        </form>
      )}
      <ScrollArea className="min-h-0 flex-1 px-1.5 pb-1.5">
        {git.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {loading && seq === 0 ? tCommon("loading") : t("noChanges")}
          </p>
        ) : (
          <GitFileTree
            files={git}
            onOpenDiff={(path) =>
              void openWorkingTreeDiff(path, { folderId: folder.id })
            }
            onOpenFilePreview={(path) => void openFilePreview(path)}
          />
        )}
        {checkpoints.length > 0 && (
          <div className="mt-2 border-t border-border/60 pt-2">
            <button
              type="button"
              onClick={() => setCheckpointsOpen((open) => !open)}
              aria-expanded={checkpointsOpen}
              className={listRowClass(false, "gap-2 px-2")}
            >
              {checkpointsOpen ? (
                <ChevronDown className="size-3 shrink-0" />
              ) : (
                <ChevronRight className="size-3 shrink-0" />
              )}
              <span className="truncate">{t("checkpoints")}</span>
            </button>
            {checkpointsOpen && (
              <div>
                {checkpoints.map((cp) => {
                  const compare = () =>
                    void openBranchDiff(cp.refName, undefined, {
                      folderId: folder.id,
                    })
                  return (
                    <div key={cp.id} className={listRowClass(false)}>
                      <button
                        type="button"
                        title={cp.label}
                        aria-label={cp.label}
                        onClick={compare}
                        className={LIST_ROW_MAIN}
                        style={{ paddingLeft: listRowIndent(0) }}
                      >
                        <MiddleTruncate text={cp.label} />
                      </button>
                      <span
                        className={cn(
                          LIST_ROW_STATUS,
                          "text-[0.6875rem] text-muted-foreground tabular-nums"
                        )}
                      >
                        {formatCheckpointTime(cp.createdAtMs)}
                      </span>
                      <span className={LIST_ROW_ACTIONS}>
                        <RowAction
                          icon={GitCompare}
                          label={t("compareCheckpoint")}
                          onClick={compare}
                        />
                        <RowAction
                          icon={RotateCcw}
                          label={t("restoreCheckpoint")}
                          disabled={checkpointBusy}
                          onClick={() => void handleRestoreCheckpoint(cp.id)}
                        />
                        <RowAction
                          icon={Trash2}
                          label={t("deleteCheckpoint")}
                          disabled={checkpointBusy}
                          onClick={() => void handleDeleteCheckpoint(cp.id)}
                          className="hover:text-destructive"
                        />
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </ScrollArea>
    </div>
  )
}
