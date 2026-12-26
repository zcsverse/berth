"use client"

import { useEffect } from "react"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore } from "@/contexts/tab-context"
import { subscribe } from "@/lib/platform"
import {
  FOLDER_OPEN_IN_WORKSPACE_EVENT,
  FOLDERS_CHANGED_EVENT,
} from "@/lib/api"
import { MEMBERS_CHANGED } from "@/components/sidebar/untracked-checkouts"
import type { FolderDetail } from "@/lib/types"

/**
 * Surfaces folders opened from the project launcher (a separate window/tab).
 * The launcher scaffolds a project; the backend upserts the folder and emits
 * `folder://open-in-workspace`. Here we add it to this workspace and open the
 * folder's project-management tab so it lands focused.
 *
 * Routing is handled by the transport: `subscribe()` binds to this window's
 * own backend (the host event stream, for local Electron and remote browser alike),
 * so only windows talking to the backend that opened the folder react — no
 * manual connection filtering needed. The detail rides on the event, so no
 * extra round-trip is required to apply it.
 */
export function WorkspaceOpenFolderListener() {
  useEffect(() => {
    let disposed = false
    const unlisten: (() => void)[] = []
    // The effect may have torn down while an async subscribe was in flight;
    // dispose immediately so we don't leak a subscription.
    const keep = (dispose: () => void) => {
      if (disposed) dispose()
      else unlisten.push(dispose)
    }

    // `berth space …` 改了空间：后端已写库，重取列表，并关掉移出项目的标签。
    void subscribe<{ removed: number[] }>(
      FOLDERS_CHANGED_EVENT,
      async ({ removed }) => {
        await useAppWorkspaceStore.getState().fetchFolders()
        const { closeTabsByFolder } = useTabStore.getState()
        for (const id of removed) closeTabsByFolder(id)
        window.dispatchEvent(new Event(MEMBERS_CHANGED))
      }
    ).then(keep)

    void (async () => {
      const dispose = await subscribe<FolderDetail>(
        FOLDER_OPEN_IN_WORKSPACE_EVENT,
        (detail) => {
          const store = useAppWorkspaceStore.getState()
          store.upsertFolder(detail)
          store.setBranch(detail.id, detail.git_branch ?? null)
          // Project Boot is an explicit add boundary. The backend may have
          // registered the repository's fixed worktree family in that call, so
          // hydrate the complete folder snapshot once; no background sync is
          // installed.
          void store.fetchFolders()
          // Only switch to the project; existing conversations remain in the
          // list until the user explicitly opens one.
          useTabStore.getState().activateFolderWorkspace(detail.id)
          void store.refreshConversations([detail.id], false)
        }
      )
      keep(dispose)
    })()

    return () => {
      disposed = true
      for (const dispose of unlisten) dispose()
    }
  }, [])

  return null
}
