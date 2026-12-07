"use client"

import { useEffect, useMemo, useRef } from "react"
import { useTranslations } from "next-intl"
import { listWorkspaceFiles, readWorkspaceFileBase64 } from "@/lib/api"
import { findOwningFolder, splitAbsPath } from "@/lib/files/file-open-target"
import type { TextFileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { toast } from "@/lib/notify"
import { openPdfDocument } from "@/lib/pdf/open-pdf-document"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { mountNotebook, type NotebookController } from "./mount-notebook"
import "./notebook.css"
import { useFileReveal } from "../shared/use-file-reveal"
import { useFileTabSave } from "../shared/use-file-tab-save"
import { ViewerLoading } from "../shared/viewer-states"

const IMPORTABLE_RE = /\.(pdf|png|jpe?g|gif|webp)$/i

export function NotebookFileViewer({
  tab,
  visible,
  active,
}: {
  tab: TextFileWorkspaceTab
  visible: boolean
  active: boolean
}) {
  useFileReveal({ tab, visible, textBuffer: true, revealLine: null })
  useFileTabSave(tab, { active, autoSaveDelayMs: 800 })
  const { updateFileTabContent } = useWorkspaceRuntimeActions()
  const { send: sendToAgent } = useSendToAgent()
  const t = useTranslations("Notebook")
  const allFolders = useAppWorkspaceStore((state) => state.allFolders)

  const { root, relPath } = useMemo(() => {
    const folder = findOwningFolder(tab.path, allFolders)
    const rootPath =
      folder?.rootPath ?? splitAbsPath(tab.path)?.rootPath ?? null
    const relative =
      rootPath && tab.path.length > rootPath.length
        ? tab.path.slice(rootPath.replace(/[\\/]+$/, "").length + 1)
        : tab.title
    return { root: rootPath, relPath: relative }
  }, [allFolders, tab.path, tab.title])

  const contentReady = !(tab.loading || (tab.stale && tab.content === ""))
  const containerRef = useRef<HTMLDivElement | null>(null)
  const controllerRef = useRef<NotebookController | null>(null)
  const lastEmittedRef = useRef<string>(tab.content)
  const latestContentRef = useRef<string>(tab.content)
  const actionsRef = useRef({ updateFileTabContent, sendToAgent, t })

  useEffect(() => {
    actionsRef.current = { updateFileTabContent, sendToAgent, t }
  }, [updateFileTabContent, sendToAgent, t])

  useEffect(() => {
    latestContentRef.current = tab.content
  }, [tab.content])

  useEffect(() => {
    if (!visible || !contentReady || !containerRef.current) return
    const container = containerRef.current
    const initial = latestContentRef.current
    lastEmittedRef.current = initial
    const controller = mountNotebook(container, {
      path: relPath,
      readOnly: Boolean(tab.readonly),
      initialContent: initial,
      onChange(next) {
        lastEmittedRef.current = next
        actionsRef.current.updateFileTabContent(tab.id, next)
      },
      async openPdf(targetPath) {
        if (!root) throw new Error(actionsRef.current.t("noProjectRoot"))
        return openPdfDocument({
          file: { rootPath: root, path: targetPath },
          revision: 0,
          signal: new AbortController().signal,
          requestPassword: async () => null,
        })
      },
      async readBase64(targetPath) {
        if (!root) throw new Error(actionsRef.current.t("noProjectRoot"))
        return readWorkspaceFileBase64(root, targetPath)
      },
      async listImportableFiles() {
        if (!root) return []
        const entries = await listWorkspaceFiles(root)
        return entries
          .filter(
            (entry) => entry.kind === "file" && IMPORTABLE_RE.test(entry.path)
          )
          .map((entry) => entry.path)
          .slice(0, 500)
      },
      // 键来自 mount-notebook 内部的固定文案表
      t: (key, values) =>
        (actionsRef.current.t as (k: string, v?: typeof values) => string)(
          key,
          values
        ),
      notify(message, level) {
        if (level === "error") toast.error(message)
        else toast.info(message)
      },
      async transcribe(notePath) {
        await actionsRef.current.sendToAgent(
          actionsRef.current.t("transcribePrompt", { path: notePath })
        )
      },
    })
    controllerRef.current = controller
    return () => {
      controller.destroy()
      controllerRef.current = null
    }
  }, [contentReady, relPath, root, tab.id, tab.readonly, visible])

  useEffect(() => {
    if (!controllerRef.current) return
    if (tab.content === lastEmittedRef.current) return
    lastEmittedRef.current = tab.content
    controllerRef.current.applyExternalContent(tab.content)
  }, [tab.content])

  if (!visible) return null
  if (!contentReady) return <ViewerLoading />
  return <div ref={containerRef} className="h-full min-h-0 w-full" />
}
