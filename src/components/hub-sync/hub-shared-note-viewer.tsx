"use client"

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { Folder, RefreshCw, Tag, Trash2 } from "lucide-react"
import {
  FileTabButton,
  useCtrlWheelZoom,
} from "@/components/files/file-viewer-runtime"
import { useMarkdownLivePreview } from "@/components/files/formats/text/use-markdown-live-preview"
import {
  viewerFallback,
  ViewerLoading,
} from "@/components/files/formats/shared/viewer-states"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTextTrigger,
} from "@/components/ui/context-menu"
import { useDocumentContext } from "@/contexts/document-context"
import { useEditorFont, useZoomLevel } from "@/hooks/use-appearance"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { getHubSessionKey, hasTextLibrary } from "@/lib/transport"
import {
  evaluateNoteDetailFreshness,
  listKnowledgeFolders,
  normalizeNoteFolder,
  useSharedKnowledge,
  type SharedNoteDetail,
} from "@/lib/hub-knowledge"
import {
  buildHubNoteTabId,
  type HubNoteWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"
import {
  closeAllHubWorkspaceTabs,
  closeHubWorkspaceTab,
  openHubNoteTab,
  updateHubWorkspaceTabTitle,
} from "./hub-workspace-tabs"

const LazyCodeEditor = lazy(() =>
  import("@/components/editor/code-editor").then((m) => ({
    default: m.CodeEditor,
  }))
)

const AUTO_SAVE_DELAY_MS = 2000

/**
 * Hub 共享笔记主阅读区视图：
 * - 顶部保留极简标题与元信息条（文件夹 / 标签 / 版本号），下方正文复用普通 Markdown
 *   同款 CodeMirror Live Preview 编辑器（读写一体，不再区分预览态与编辑态）；
 * - 支持停笔自动保存与 Cmd/Ctrl+S 立即保存，离线或只读权限自动锁为只读；
 * - 保留乐观锁冲突检测、远端更新提醒与 R17 切域清理。
 */
export function HubSharedNoteViewer({
  tab,
  active = true,
}: {
  tab: HubNoteWorkspaceTab
  active?: boolean
}) {
  const t = useTranslations("HubSync")
  const tPanel = useTranslations("Folder.fileWorkspacePanel")
  const { registerDocument } = useDocumentContext()
  const isNew = tab.noteId === null
  const {
    status,
    canWrite,
    headers,
    notes,
    staleNoteIds,
    acknowledgeNoteRefresh,
    loadNote,
    createNote,
    updateNote,
    deleteNote,
  } = useSharedKnowledge(null)

  const [detail, setDetail] = useState<SharedNoteDetail | null>(null)
  const [title, setTitle] = useState("")
  // 所在目录（规范化路径，"" = 不在目录里）；输入框失焦 / 回车才提交，避免打字中途自动保存把笔记挪进半截目录
  const [folder, setFolder] = useState("")
  const [markdown, setMarkdown] = useState("")
  const [loading, setLoading] = useState(!isNew)
  const [busy, setBusy] = useState(false)
  const [isComposing, setIsComposing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflictRev, setConflictRev] = useState<number | null>(null)

  // 最近一次已加载或已落盘的快照，用于精确判断是否有未保存改动
  const [savedSnapshot, setSavedSnapshot] = useState({
    title: "",
    folder: "",
    markdown: "",
  })
  const folderListId = useId()
  const folderOptions = useMemo(() => listKnowledgeFolders(notes), [notes])
  const commitFolder = (raw: string) =>
    setFolder(normalizeNoteFolder(raw) ?? "")

  const viewerContainerRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const { openFilePreview } = useWorkspaceRuntimeActions()
  const { zoomLevel } = useZoomLevel()
  const {
    editorFontStack,
    editorFontSize,
    editorLigatures,
    editorWordWrap,
    setEditorWordWrap,
    editorVim,
  } = useEditorFont()
  const fileZoom = useWorkspaceFileStore(
    (state) => state.fileZoomByTab[tab.id] ?? 100
  )
  const setFileZoom = useWorkspaceFileStore((state) => state.setFileZoom)
  const handleWheelZoom = useCallback(
    (direction: "in" | "out") => {
      const current =
        useWorkspaceFileStore.getState().fileZoomByTab[tab.id] ?? 100
      setFileZoom(tab.id, current + (direction === "in" ? 10 : -10))
    },
    [setFileZoom, tab.id]
  )
  useCtrlWheelZoom(viewerContainerRef, handleWheelZoom, true)

  const markdownLivePreview = useMarkdownLivePreview({
    enabled: true,
    path: null,
    docDir: null,
    previewRoot: null,
    owningFolder: null,
    openFilePreview,
  })

  // R17：切域 / 换凭据 / 退网 / 撤权时清理所有已打开的 Hub Tab，防止串域残留。
  const sessionKey = status ? getHubSessionKey(status) : null
  const sessionKeyRef = useRef(sessionKey)
  const loadSeqRef = useRef(0)
  const loadedOnceRef = useRef(false)
  useEffect(() => {
    if (!sessionKey) return
    const previous = sessionKeyRef.current
    sessionKeyRef.current = sessionKey
    if (previous !== null && previous !== sessionKey) {
      loadSeqRef.current += 1
      closeAllHubWorkspaceTabs()
    }
  }, [sessionKey])

  const syncFormFromDetail = useCallback((next: SharedNoteDetail) => {
    setTitle(next.summary.title)
    setFolder(next.summary.folder ?? "")
    setMarkdown(next.body.markdown)
    setSavedSnapshot({
      title: next.summary.title,
      folder: next.summary.folder ?? "",
      markdown: next.body.markdown,
    })
  }, [])

  const fetchNote = useCallback(
    async (noteId: string) => {
      const seq = ++loadSeqRef.current
      const reqSession = sessionKeyRef.current
      setLoading(true)
      setError(null)
      setConflictRev(null)
      try {
        const loaded = await loadNote(noteId)
        if (
          !mountedRef.current ||
          seq !== loadSeqRef.current ||
          reqSession !== sessionKeyRef.current
        ) {
          return
        }
        // 打开时就读不到：笔记已被删除（重启恢复的标签会遇到）
        if (!loaded && !loadedOnceRef.current) {
          closeHubWorkspaceTab(tab.id)
          return
        }
        loadedOnceRef.current = true
        setDetail(loaded)
        if (loaded) {
          syncFormFromDetail(loaded)
          acknowledgeNoteRefresh(noteId)
          updateHubWorkspaceTabTitle(tab.id, loaded.summary.title)
        }
      } catch (err) {
        if (mountedRef.current && seq === loadSeqRef.current) {
          setError(toErrorMessage(err))
        }
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) {
          setLoading(false)
        }
      }
    },
    [acknowledgeNoteRefresh, loadNote, syncFormFromDetail, tab.id]
  )

  const available = hasTextLibrary(status)
  useEffect(() => {
    if (tab.noteId && sessionKey && available) {
      void fetchNote(tab.noteId)
    }
  }, [fetchNote, tab.noteId, sessionKey, available])

  const isDirty =
    title !== savedSnapshot.title ||
    folder !== savedSnapshot.folder ||
    markdown !== savedSnapshot.markdown

  // 笔记加载完成或正文变化时，按与宿主一致的 id 登记完整 Markdown 正文上下文。
  useEffect(() => {
    if (!active) return
    if (!isNew && loading && !detail) return
    const effectiveTitle = title.trim() || detail?.summary.title || tab.title
    const revision = detail
      ? isDirty
        ? `${detail.summary.revision}:dirty`
        : `${detail.summary.revision}:${detail.summary.updatedAt}`
      : isNew
        ? "new"
        : null
    registerDocument({
      id: buildHubNoteTabId(tab.noteId),
      kind: "hub-note",
      title: effectiveTitle,
      path: null,
      url: null,
      mime: "text/markdown",
      content: markdown,
      revision,
    })
  }, [
    active,
    detail,
    isDirty,
    isNew,
    loading,
    markdown,
    registerDocument,
    tab.noteId,
    tab.title,
    title,
  ])

  const freshness =
    detail && status
      ? evaluateNoteDetailFreshness(detail, headers, staleNoteIds)
      : "fresh"

  const saveInFlightRef = useRef(false)
  const handleSave = useCallback(async () => {
    const trimmedTitle = title.trim()
    if (!canWrite || saveInFlightRef.current || !trimmedTitle) return
    if (!isNew && !detail) return
    if (!isNew && !isDirty) return

    saveInFlightRef.current = true
    setBusy(true)
    setError(null)
    setConflictRev(null)
    const submittedTitle = title
    const submittedFolder = folder
    const submittedMarkdown = markdown
    try {
      if (isNew) {
        const res = await createNote({
          title: submittedTitle,
          folder: submittedFolder,
          markdown: submittedMarkdown,
        })
        if (!mountedRef.current) return
        if (res.status === "applied") {
          openHubNoteTab(res.header.id, trimmedTitle)
          closeHubWorkspaceTab(tab.id)
        } else {
          setConflictRev(res.conflict.current_rev)
        }
      } else if (detail) {
        const res = await updateNote({
          id: detail.summary.id,
          baseRev: detail.summary.revision,
          title: submittedTitle,
          folder: submittedFolder,
          markdown: submittedMarkdown,
          baseMeta: detail.rawMeta,
          baseBody: detail.rawBody,
        })
        if (!mountedRef.current) return
        if (res.status === "applied") {
          // 原地推进版本与快照，不回写编辑器正文，避免吞掉保存期间的新输入
          setSavedSnapshot({
            title: submittedTitle,
            folder: submittedFolder,
            markdown: submittedMarkdown,
          })
          setDetail((prev) =>
            prev
              ? {
                  ...prev,
                  summary: {
                    ...prev.summary,
                    title: trimmedTitle,
                    folder: submittedFolder || null,
                    revision: res.header.revision,
                    updatedAt: res.header.updated_at,
                  },
                  body: {
                    ...prev.body,
                    markdown: submittedMarkdown,
                  },
                  rawMeta: res.header.meta
                    ? { ...res.header.meta }
                    : prev.rawMeta,
                  rawBody: {
                    ...prev.rawBody,
                    markdown: submittedMarkdown,
                  },
                }
              : prev
          )
          acknowledgeNoteRefresh(res.header.id)
          updateHubWorkspaceTabTitle(tab.id, trimmedTitle)
        } else {
          setConflictRev(res.conflict.current_rev)
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(toErrorMessage(err))
      }
    } finally {
      saveInFlightRef.current = false
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }, [
    acknowledgeNoteRefresh,
    canWrite,
    createNote,
    detail,
    folder,
    isDirty,
    isNew,
    markdown,
    tab.id,
    title,
    updateNote,
  ])

  // 停笔自动保存：与普通 Markdown 文件保持一致的 2s 防抖；IME 组字、冲突或远端变更时暂停
  useEffect(() => {
    if (
      !canWrite ||
      !isDirty ||
      busy ||
      isComposing ||
      conflictRev != null ||
      freshness !== "fresh" ||
      !title.trim()
    ) {
      return
    }
    const timer = setTimeout(() => {
      void handleSave()
    }, AUTO_SAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [
    busy,
    canWrite,
    conflictRev,
    freshness,
    handleSave,
    isComposing,
    isDirty,
    title,
    folder,
    markdown,
  ])

  // 窗口失焦时及时保存未落盘改动
  const latestSaveRef = useRef(handleSave)
  useEffect(() => {
    latestSaveRef.current = handleSave
  }, [handleSave])
  const canBlurSaveRef = useRef(false)
  useEffect(() => {
    canBlurSaveRef.current =
      canWrite &&
      isDirty &&
      !busy &&
      !isComposing &&
      conflictRev == null &&
      freshness === "fresh" &&
      Boolean(title.trim())
  }, [busy, canWrite, conflictRev, freshness, isComposing, isDirty, title])

  useEffect(() => {
    const onBlur = () => {
      if (canBlurSaveRef.current) {
        void latestSaveRef.current()
      }
    }
    window.addEventListener("blur", onBlur)
    return () => window.removeEventListener("blur", onBlur)
  }, [])

  const handleDelete = useCallback(async () => {
    if (!canWrite || busy || !detail) return
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      const res = await deleteNote({
        id: detail.summary.id,
        baseRev: detail.summary.revision,
      })
      if (!mountedRef.current) return
      if (res.status === "applied") {
        closeHubWorkspaceTab(tab.id)
      } else {
        setConflictRev(res.conflict.current_rev)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(toErrorMessage(err))
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }, [busy, canWrite, deleteNote, detail, tab.id])

  const displayTags = detail?.summary.tags ?? []
  const editorReady = isNew || detail !== null || !loading
  const isEditorReadOnly = !canWrite || (!isNew && loading && !detail)

  return (
    <div
      ref={viewerContainerRef}
      className="flex h-full min-h-0 flex-col bg-background"
      onKeyDown={(event) => {
        if (
          (event.metaKey || event.ctrlKey) &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault()
          void handleSave()
        }
      }}
    >
      {!isNew && tab.noteId ? (
        <FileTabButton
          icon={RefreshCw}
          label={t("refresh")}
          onClick={() => void fetchNote(tab.noteId!)}
        />
      ) : null}
      {!isNew && canWrite && detail ? (
        <FileTabButton
          icon={Trash2}
          label={t("delete")}
          onClick={() => void handleDelete()}
        />
      ) : null}

      {(!canWrite || error || conflictRev != null || freshness !== "fresh") && (
        <div className="shrink-0 space-y-1.5 border-b border-border/60 px-6 py-2 text-xs">
          {status && !canWrite ? (
            <div className="text-muted-foreground">
              {status?.online ? t("readonly") : t("offline")}
            </div>
          ) : null}
          {error ? <div className="text-destructive">{error}</div> : null}
          {conflictRev != null ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-700 dark:text-amber-300">
              <span>{t("conflict", { rev: conflictRev })}</span>
              {detail ? (
                <button
                  type="button"
                  onClick={() => void fetchNote(detail.summary.id)}
                  className="font-medium underline underline-offset-2"
                >
                  {t("reload")}
                </button>
              ) : null}
            </div>
          ) : null}
          {freshness === "deleted" ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-destructive">
              {t("deletedRemotely")}
            </div>
          ) : freshness === "stale" && detail ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-700 dark:text-amber-300">
              <span>{t("stale")}</span>
              <button
                type="button"
                onClick={() => void fetchNote(detail.summary.id)}
                className="font-medium underline underline-offset-2"
              >
                {t("reload")}
              </button>
            </div>
          ) : null}
        </div>
      )}

      {loading && !detail && !isNew ? (
        <ViewerLoading label={tPanel("loadingEditor")} />
      ) : (
        <>
          <header className="shrink-0 border-b border-border/50 px-6 py-3">
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onCompositionStart={() => setIsComposing(true)}
              onCompositionEnd={() => setIsComposing(false)}
              placeholder={t("titlePlaceholder")}
              readOnly={!canWrite}
              autoFocus={isNew}
              className="w-full bg-transparent text-lg font-semibold tracking-tight text-foreground outline-none placeholder:text-muted-foreground/60"
            />
            {detail || (isNew && canWrite) ? (
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {canWrite ? (
                  // 选已有目录或输入新路径（`/` 分层）；失焦 / 回车提交，Esc 还原
                  <label className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5">
                    <Folder className="size-3 shrink-0" />
                    <input
                      key={folder}
                      type="text"
                      list={folderListId}
                      defaultValue={folder}
                      aria-label={t("folder")}
                      placeholder={t("folder")}
                      onBlur={(e) => commitFolder(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") e.currentTarget.value = folder
                        if (e.key === "Enter" || e.key === "Escape")
                          e.currentTarget.blur()
                      }}
                      className="field-sizing-content min-w-12 max-w-80 bg-transparent outline-none placeholder:text-muted-foreground/60"
                    />
                    <datalist id={folderListId}>
                      {folderOptions.map((path) => (
                        <option key={path} value={path} />
                      ))}
                    </datalist>
                  </label>
                ) : folder ? (
                  <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5">
                    <Folder className="size-3" />
                    {folder}
                  </span>
                ) : null}
                {displayTags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5"
                  >
                    <Tag className="size-2.5" />
                    {tag}
                  </span>
                ))}
                {detail ? (
                  <span
                    className={cn(
                      "ml-auto inline-flex items-center gap-1.5 font-mono text-[0.6875rem] text-muted-foreground/80"
                    )}
                  >
                    {busy ? (
                      <RefreshCw className="size-3 animate-spin" />
                    ) : null}
                    v{detail.summary.revision}
                  </span>
                ) : null}
              </div>
            ) : null}
          </header>

          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
            {editorReady ? (
              <ContextMenu>
                <ContextMenuTextTrigger asChild>
                  <div className="h-full min-h-0 min-w-0 max-w-full overflow-hidden">
                    <Suspense fallback={viewerFallback}>
                      <LazyCodeEditor
                        documentId={`hub-note:${tab.id}`}
                        value={markdown}
                        appearance={{
                          fontFamily: editorFontStack,
                          fontSize:
                            (editorFontSize * zoomLevel * fileZoom) / 10_000,
                          fontLigatures: editorLigatures,
                          wordWrap: editorWordWrap,
                        }}
                        capabilities={{
                          readOnly: isEditorReadOnly,
                          search: true,
                          lineNumbers: false,
                          vim: editorVim,
                        }}
                        languageExtension={markdownLivePreview ?? []}
                        onChange={setMarkdown}
                        onCompositionChange={setIsComposing}
                        className="h-full min-h-0 min-w-0 max-w-full overflow-hidden"
                      />
                    </Suspense>
                  </div>
                </ContextMenuTextTrigger>
                <ContextMenuContent>
                  <ContextMenuItem
                    onSelect={() => setEditorWordWrap(!editorWordWrap)}
                  >
                    {tPanel("toggleWordWrap")}
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            ) : (
              <ViewerLoading label={tPanel("loadingEditor")} />
            )}
          </div>
        </>
      )}
    </div>
  )
}
