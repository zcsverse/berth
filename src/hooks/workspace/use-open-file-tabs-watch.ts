"use client"

// Workspace-shell external-change watcher for open file tabs.
//
// A file tab is identified by its absolute path; folder association is
// DERIVED here: the watcher subscribes (paths-only) to the workspace FS stream
// of each open file's owning folder root — regardless of which
// folder/conversation is active and whether the (lazy) aux file tree is
// mounted. One stream per project, shared with the file tree, instead of one
// per parent directory (except container roots, see `watchRootFor`). Tabs outside every registered folder get no live stream; they are
// covered by the activation-time freshness pass at the bottom of this hook
// (plus the provider's save pre-verify and the backend's etag CAS).
//
// Performance model (the load-bearing part):
//   • The subscription effect depends ONLY on `watchSignature`, a
//     collision-safe JSON string of the sorted owning folder roots derived
//     from the open tabs' paths. Keystrokes churn `fileTabs` every render, but the
//     signature string stays identical, so subscriptions are never torn
//     down/rebuilt on typing — and the backend stream never restarts.
//   • Resource tabs advance once per delivered workspace-resource envelope
//     with zero reads. For text tabs, only the ACTIVE tab is reconciled
//     eagerly; affected background tabs are batch-marked stale.
//   • Our own saves echo back as change events. A one-shot etag record
//     per save suppresses the immediate re-mark so switching tabs after
//     an autosave doesn't flash a pointless reload.
import { useEffect, useMemo, useRef, type RefObject } from "react"
import {
  findOwningFolder,
  isPathUnderRoot,
  isVirtualPreviewPath,
  joinRootRel,
  normalizeAbsPath,
  splitAbsPath,
} from "@/lib/files/file-open-target"
import { findMissingFiles } from "@/lib/api"
import { fileOpenStrategyFromPath } from "@/lib/files/file-open-strategy"
import { getWorkspaceStateStore } from "@/hooks/workspace/use-workspace-state-store"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import {
  workspaceFileRuntime,
  type WorkspaceExternalConflict,
} from "@/lib/workspace/workspace-file-runtime"
import type { FileEditContent } from "@/lib/types"

export type { WorkspaceExternalConflict } from "@/lib/workspace/workspace-file-runtime"
import {
  isResourceFileTab,
  isTextFileTab,
} from "@/lib/files/file-workspace-tab"

// True when `tabPath` (absolute, normalized) is a changed path itself or
// sits under a changed directory. Boundary-safe: walks the tab path's
// ancestor segments and looks each up in the changed set — "/a/foo" never
// matches a change reported for "/a/foobar", and the cost is O(depth),
// not O(changed).
function tabPathAffected(tabPath: string, changedSet: Set<string>): boolean {
  const normalized = normalizeAbsPath(tabPath)
  if (changedSet.has(normalized)) return true
  let slash = normalized.lastIndexOf("/")
  while (slash > 0) {
    if (changedSet.has(normalized.slice(0, slash))) return true
    slash = normalized.lastIndexOf("/", slash - 1)
  }
  return false
}

// 里面还套着别的已登记项目的根（把家目录当项目）是容器，不是一个项目：整棵监听会撞上后端的
// 目录上限，且别处的变动不断触发全量核对。这种根只监听文件所在的目录。
// ponytail: 直接放在容器根下的文件仍监听整个根；真遇到再给后端加「只监听这一层」。
function watchRootFor(
  tabPath: string,
  ownerRoot: string,
  allFolders: ReadonlyArray<{ path: string }>
): string {
  const isContainer = allFolders.some((folder) =>
    isPathUnderRoot(folder.path, ownerRoot)
  )
  return isContainer
    ? (splitAbsPath(tabPath)?.rootPath ?? ownerRoot)
    : ownerRoot
}

export interface UseOpenFileTabsWatchParams {
  // Render-scoped tab list — used ONLY to derive the watch signature.
  fileTabs: FileWorkspaceTab[]
  // Latest-state readers supplied by the shell; the file store remains the
  // authoritative tab owner.
  fileTabsRef: RefObject<FileWorkspaceTab[]>
  activeFileTabIdRef: RefObject<string | null>
  // Render-scoped active tab for the stale-on-activation pass.
  activeFileTab: FileWorkspaceTab | null
  // Registered folders — the derivation source for which open files are
  // eligible for a live watch. Render-scoped; participates in the signature
  // memo so folder add/remove (and path changes) re-key subscriptions.
  allFolders: ReadonlyArray<{ id: number; path: string }>
  // Headless runtime actions (stable identities).
  openFilePreview: (
    path: string,
    options?: {
      line?: number
      reload?: boolean
      folderId?: number
      readonly?: boolean
      lifetime?: "global" | "project"
    }
  ) => Promise<void>
  closeFileTab: (tabId: string) => Promise<void> | void
  /** 磁盘文件/目录消失后的统一收敛：干净 Tab 跨作用域关闭，脏 Tab 保留并标已删除。 */
  handleFilesMissing?: (paths: readonly string[]) => void
  /** 磁盘文件重新出现后清除已删除标记。 */
  clearFileTabsMissing?: (paths: readonly string[]) => void
  /** 后台静默重读（如图片外部被改写后刷新内存 blob）。 */
  reloadOpenFileBackground?: (path: string) => Promise<void>
  /** 批量存在性校验（默认调后端 `findMissingFiles`，单测可注入）。 */
  checkMissingFiles?: (paths: string[]) => Promise<string[]>
  bumpResourceRevision: (path: string) => void
  applyExternalReload: (
    path: string,
    fetched: FileEditContent
  ) => void | Promise<void>
  markTabsStale: (path: string) => void
  markTabsStaleBatch: (paths: string[]) => void
  rejectFileTab: (path: string, errorMessage: string) => void
  enqueueExternalConflict: (conflict: WorkspaceExternalConflict) => void
  // One-shot save-echo suppression (owned by the headless runtime save path).
  consumeSelfWriteEcho: (path: string) => boolean
}

export function useOpenFileTabsWatch({
  fileTabs,
  fileTabsRef,
  activeFileTabIdRef,
  activeFileTab,
  allFolders,
  openFilePreview,
  closeFileTab,
  handleFilesMissing,
  clearFileTabsMissing,
  reloadOpenFileBackground,
  checkMissingFiles = findMissingFiles,
  bumpResourceRevision,
  applyExternalReload,
  markTabsStale,
  markTabsStaleBatch,
  rejectFileTab,
  enqueueExternalConflict,
  consumeSelfWriteEcho,
}: UseOpenFileTabsWatchParams): void {
  // Collision-safe, stable-by-value signature of the roots needed by open file
  // tabs: one watch root per project, deduplicated. JSON encoding
  // (not join) means no path content can forge a separator. Recomputed per
  // render (cheap O(tabs × folders)); the effect only re-runs when the
  // resulting directory set changes.
  const watchSignature = useMemo(() => {
    const watchRoots = new Set<string>()
    for (const tab of fileTabs) {
      if (tab.kind !== "file" || !tab.path) continue
      const owner = findOwningFolder(tab.path, allFolders)
      if (owner)
        watchRoots.add(watchRootFor(tab.path, owner.rootPath, allFolders))
    }
    const entries = [...watchRoots].sort()
    return JSON.stringify(entries)
  }, [fileTabs, allFolders])

  useEffect(() => {
    const targets = JSON.parse(watchSignature) as string[]
    if (targets.length === 0) return

    const subscriptions = targets.map((rootPath) => {
      const store = getWorkspaceStateStore(rootPath)
      // Paths-only: tab watching consumes changed_paths exclusively, so this
      // never triggers a tree walk or `git status`. The backend watches the
      // whole project at any depth (one registration shared with the tree).
      const token = store.acquire("paths")

      // Per-root drainer: coalesces text paths via queueMicrotask and a single
      // in-flight loop. Resource envelopes are retained individually because
      // each delivery advances the renderer's source revision exactly once.
      const pendingPaths = new Set<string>()
      const pendingRemovedPaths = new Set<string>()
      let pendingFullScan = false
      const pendingResourceEnvelopes: Array<{
        paths: string[]
        fullScan: boolean
      }> = []
      let flushScheduled = false
      let flushPromise: Promise<void> | null = null
      let disposed = false

      const reportMissingTabs = (tabs: ReadonlyArray<FileWorkspaceTab>) => {
        if (tabs.length === 0) return
        if (handleFilesMissing) {
          const paths = tabs
            .map((tab) => tab.path)
            .filter((path): path is string => Boolean(path))
          if (paths.length > 0) handleFilesMissing(paths)
          return
        }
        for (const tab of tabs) {
          if (!tab.path) continue
          if (isTextFileTab(tab) && tab.isDirty) {
            markTabsStale(tab.path)
          } else {
            void closeFileTab(tab.id)
          }
        }
      }

      const reconcileChanges = async (
        paths: string[],
        removedPaths: string[],
        fullScan: boolean,
        resourceEnvelopes: ReadonlyArray<{
          paths: string[]
          fullScan: boolean
        }>
      ): Promise<void> => {
        // Tabs covered by THIS stream: boundary containment on the
        // absolute path. Every subscribed root is an independent delivery
        // source: if nested roots both deliver an envelope for one resource,
        // each delivered envelope advances its revision once.
        const openFileTabs = (fileTabsRef.current ?? []).filter(
          (t) =>
            t.kind === "file" &&
            t.path &&
            !t.loading &&
            !isVirtualPreviewPath(t.path) &&
            isPathUnderRoot(t.path, rootPath)
        )
        if (openFileTabs.length === 0) return

        const handledMissingIds = new Set<string>()

        // ① 优先处理后端在防抖后确认已从磁盘消失的路径（覆盖所有文件类型、后台与跨项目 Tab）。
        if (removedPaths.length > 0) {
          const removedSet = new Set(
            removedPaths.map((rel) => joinRootRel(rootPath, rel))
          )
          const removedTabs = openFileTabs.filter(
            (t) => t.path && tabPathAffected(t.path, removedSet)
          )
          if (removedTabs.length > 0) {
            for (const tab of removedTabs) handledMissingIds.add(tab.id)
            reportMissingTabs(removedTabs)
          }
        }

        // ② 溢出批次 / resync_hint（如 git checkout 批量切换）无逐路径清单：
        // 对该根下仍然打开的磁盘 Tab 做一次轻量批量存在性复核，清理已消失的 Tab。
        if (fullScan) {
          const remainingTabs = openFileTabs.filter(
            (t) => !handledMissingIds.has(t.id) && Boolean(t.path)
          )
          if (remainingTabs.length > 0) {
            const checkedPaths = remainingTabs
              .map((t) => t.path)
              .filter((p): p is string => Boolean(p))
            const missing = await checkMissingFiles(checkedPaths).catch(
              () => []
            )
            if (disposed) return
            if (missing.length > 0) {
              const missingSet = new Set(missing.map(normalizeAbsPath))
              const missingTabs = remainingTabs.filter(
                (t) => t.path && missingSet.has(normalizeAbsPath(t.path))
              )
              for (const tab of missingTabs) handledMissingIds.add(tab.id)
              reportMissingTabs(missingTabs)
            }
          }
        }

        const liveOpenTabs = openFileTabs.filter(
          (t) => !handledMissingIds.has(t.id)
        )
        if (liveOpenTabs.length === 0) return

        const candidates = (() => {
          if (fullScan) return liveOpenTabs
          // changed_paths are root-relative; join onto the stream root so
          // they compare byte-identically with tab identities.
          const changedSet = new Set(
            paths.map((rel) => joinRootRel(rootPath, rel))
          )
          return liveOpenTabs.filter(
            (t) => t.path && tabPathAffected(t.path, changedSet)
          )
        })()
        if (candidates.length === 0) return

        // ③ 曾被标记 missingOnDisk 的脏 Tab 若在磁盘重新出现，清除删除态。
        if (clearFileTabsMissing) {
          const restoredPaths = candidates
            .filter((tab) => tab.missingOnDisk && tab.path)
            .map((tab) => tab.path as string)
          if (restoredPaths.length > 0) {
            clearFileTabsMissing(restoredPaths)
          }
        }

        const resourceChanges = resourceEnvelopes.map((envelope) => ({
          fullScan: envelope.fullScan,
          changedSet: envelope.fullScan
            ? null
            : new Set(envelope.paths.map((rel) => joinRootRel(rootPath, rel))),
        }))

        const matchesResource = (
          path: string,
          change: { fullScan: boolean; changedSet: Set<string> | null }
        ) =>
          (change.fullScan ||
            (change.changedSet != null &&
              tabPathAffected(path, change.changedSet))) &&
          !consumeSelfWriteEcho(path)

        // Apply resource policy before splitting text tabs by activation.
        // Background text tabs cost zero disk reads (batched stale mark),
        // while only the active text tab gets eager read+resolve treatment.
        const activeId = activeFileTabIdRef.current
        const staleBatch: string[] = []
        const eager: FileWorkspaceTab[] = []
        for (const tab of candidates) {
          if (!tab.path) continue
          const strategy = fileOpenStrategyFromPath(tab.path)
          if (strategy.reloadPolicy === "workspace-resource") {
            if (strategy.previewKind === "image" && reloadOpenFileBackground) {
              if (resourceChanges.some((c) => matchesResource(tab.path!, c)))
                void reloadOpenFileBackground(tab.path)
            } else {
              for (const change of resourceChanges) {
                if (matchesResource(tab.path, change))
                  bumpResourceRevision(tab.path)
              }
            }
            continue
          }
          if (strategy.reloadPolicy === "self-managed") continue
          if (tab.id === activeId) {
            eager.push(tab)
            continue
          }
          // Clean tab whose etag matches a just-issued save of ours: the
          // event is (with overwhelming likelihood) our own write echo.
          // One-shot: the record is consumed, so any FURTHER event for
          // this path marks stale normally.
          if (
            (!isTextFileTab(tab) || !tab.isDirty) &&
            consumeSelfWriteEcho(tab.path)
          ) {
            continue
          }
          staleBatch.push(tab.path)
        }
        if (staleBatch.length > 0) {
          markTabsStaleBatch(staleBatch)
        }

        for (const tab of eager) {
          if (disposed) return
          const path = tab.path
          if (!path) continue

          if (consumeSelfWriteEcho(path)) continue

          const decision = await workspaceFileRuntime.inspectExternalChange(
            tab.id
          )
          if (disposed) return

          if (decision.kind === "none") continue

          if (decision.kind === "reload") {
            void applyExternalReload(decision.path, decision.latest)
            continue
          }

          if (decision.kind === "missing") {
            const liveTab = (fileTabsRef.current ?? []).find(
              (t) => t.id === tab.id
            )
            if (liveTab) {
              reportMissingTabs([liveTab])
            }
            continue
          }

          // Conflict. Re-read activation AFTER the resolve await: if the
          // user switched away mid-read, degrade to a stale mark instead
          // of popping a dialog for a tab they just left.
          if (tab.id === activeFileTabIdRef.current) {
            enqueueExternalConflict({
              path: decision.path,
              diskContent: decision.diskContent,
              unsavedContent: decision.unsavedContent,
              signature: decision.signature,
            })
          } else {
            markTabsStale(decision.path)
          }
        }
      }

      const ensureFlushing = () => {
        if (flushPromise || flushScheduled) return
        flushScheduled = true
        queueMicrotask(() => {
          flushScheduled = false
          if (disposed) return
          flushPromise = (async () => {
            try {
              // Drain anything pending — including envelopes that arrive
              // while awaiting reconcileChanges; their paths land in
              // pendingPaths and the next loop iteration picks them up.
              while (
                !disposed &&
                (pendingPaths.size > 0 ||
                  pendingRemovedPaths.size > 0 ||
                  pendingFullScan ||
                  pendingResourceEnvelopes.length > 0)
              ) {
                const paths = Array.from(pendingPaths)
                pendingPaths.clear()
                const removedPaths = Array.from(pendingRemovedPaths)
                pendingRemovedPaths.clear()
                const fullScan = pendingFullScan
                pendingFullScan = false
                const resourceEnvelopes = pendingResourceEnvelopes.splice(0)
                await reconcileChanges(
                  paths,
                  removedPaths,
                  fullScan,
                  resourceEnvelopes
                )
              }
            } finally {
              flushPromise = null
            }
          })()
        })
      }

      const unsubscribe = store.subscribeEnvelopes(
        ({ changed_paths, removed_paths, kind }) => {
          const fullScan =
            kind === "resync_hint" ||
            !changed_paths ||
            changed_paths.length === 0
          pendingResourceEnvelopes.push({
            paths: changed_paths ?? [],
            fullScan,
          })
          if (removed_paths && removed_paths.length > 0) {
            for (const path of removed_paths) {
              pendingRemovedPaths.add(path)
            }
          }
          if (fullScan) {
            // Resync or untargeted event — we cannot scope work, so cover
            // every open tab under this root. Targeted paths from later
            // envelopes are additive (full scan is a superset).
            pendingFullScan = true
          } else {
            for (const path of changed_paths) {
              pendingPaths.add(path)
            }
          }
          ensureFlushing()
        }
      )

      return () => {
        disposed = true
        unsubscribe()
        pendingPaths.clear()
        pendingRemovedPaths.clear()
        pendingResourceEnvelopes.length = 0
        store.release(token)
      }
    })

    return () => {
      for (const dispose of subscriptions) dispose()
    }
  }, [
    watchSignature,
    fileTabsRef,
    activeFileTabIdRef,
    closeFileTab,
    handleFilesMissing,
    clearFileTabsMissing,
    reloadOpenFileBackground,
    checkMissingFiles,
    bumpResourceRevision,
    applyExternalReload,
    markTabsStale,
    markTabsStaleBatch,
    rejectFileTab,
    enqueueExternalConflict,
    consumeSelfWriteEcho,
  ])

  // Activation pass — one effect, three exclusive branches, no double
  // reads:
  //   ① stale + clean  → reload via openFilePreview's decideLoad promotion.
  //   ② stale + dirty  → conflict detection via the resolver.
  //   ③ unwatched fresh-check: a text tab OUTSIDE every registered folder
  //     has no live stream, so verify it against disk once per activation
  //     TRANSITION (never per re-render/keystroke; the ref below records
  //     the id even on skipped runs so a cold load doesn't double-read).
  const lastActivationCheckedTabIdRef = useRef<string | null>(null)
  useEffect(() => {
    const tab = activeFileTab
    if (!tab || tab.kind !== "file") {
      lastActivationCheckedTabIdRef.current = null
      return
    }
    const isTransition = lastActivationCheckedTabIdRef.current !== tab.id
    lastActivationCheckedTabIdRef.current = tab.id

    // Generated in-memory previews are not disk files. Treating them as
    // unwatched paths would read `/__berth_preview__/…` and replace the
    // buffer with "Folder does not exist".
    if (isVirtualPreviewPath(tab.path)) return

    if (tab.stale && !tab.loading) {
      if (isResourceFileTab(tab)) {
        void openFilePreview(tab.path, { reload: true })
        return
      }
      if (!tab.isDirty) {
        // Clean stale — decideLoad promotes this reopen to a reload.
        void openFilePreview(tab.path, { reload: true })
        return
      }
      void (async () => {
        const decision = await workspaceFileRuntime.inspectExternalChange(
          tab.id
        )
        if (decision.kind === "conflict") {
          enqueueExternalConflict({
            path: decision.path,
            diskContent: decision.diskContent,
            unsavedContent: decision.unsavedContent,
            signature: decision.signature,
          })
        } else if (decision.kind === "reload") {
          void applyExternalReload(decision.path, decision.latest)
        } else if (decision.kind === "missing") {
          // File vanished while the dirty buffer sat in a non-active tab.
          // The buffer is still dirty here (this branch only runs for
          // tab.isDirty === true) so we keep the tab with a deleted marker —
          // refusing to silently lose the user's unsaved edits.
          if (handleFilesMissing) {
            handleFilesMissing([decision.path])
          } else {
            markTabsStale(decision.path)
          }
        }
      })()
      return
    }

    // Branch ③ — activation freshness for unwatched tabs (outside registered folders).
    if (!isTransition) return
    if (tab.loading || tab.saveState === "saving") return
    if (findOwningFolder(tab.path, allFolders)) return
    if (!isTextFileTab(tab)) {
      const targetPath = tab.path
      void checkMissingFiles([targetPath])
        .then((missing) => {
          if (missing.length === 0) return
          if (handleFilesMissing) {
            handleFilesMissing(missing)
          } else {
            void closeFileTab(tab.id)
          }
        })
        .catch(() => undefined)
      return
    }
    void (async () => {
      const decision = await workspaceFileRuntime.inspectExternalChange(tab.id)
      if (decision.kind === "conflict") {
        clearFileTabsMissing?.([decision.path])
        enqueueExternalConflict({
          path: decision.path,
          diskContent: decision.diskContent,
          unsavedContent: decision.unsavedContent,
          signature: decision.signature,
        })
      } else if (decision.kind === "reload") {
        void applyExternalReload(decision.path, decision.latest)
      } else if (decision.kind === "missing") {
        const liveTab = (fileTabsRef.current ?? []).find((t) => t.id === tab.id)
        if (!liveTab) return
        if (handleFilesMissing) {
          handleFilesMissing([decision.path])
        } else if (isTextFileTab(liveTab) && liveTab.isDirty) {
          markTabsStale(decision.path)
        } else {
          void closeFileTab(tab.id)
        }
      }
    })()
  }, [
    activeFileTab,
    fileTabsRef,
    allFolders,
    openFilePreview,
    closeFileTab,
    handleFilesMissing,
    clearFileTabsMissing,
    checkMissingFiles,
    applyExternalReload,
    enqueueExternalConflict,
    markTabsStale,
    rejectFileTab,
  ])
}
