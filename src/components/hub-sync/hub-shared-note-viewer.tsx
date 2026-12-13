"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Eye, Folder, Pencil, RefreshCw, Save, Tag, Trash2 } from "lucide-react"
import { FileTabButton } from "@/components/files/file-viewer-runtime"
import { MessageResponse } from "@/components/ai-elements/message"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { getHubSessionKey } from "@/lib/transport"
import {
  evaluateNoteDetailFreshness,
  useSharedKnowledge,
  type SharedNoteDetail,
} from "@/lib/hub-knowledge"
import type { HubNoteWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"
import {
  closeAllHubWorkspaceTabs,
  closeHubWorkspaceTab,
  openHubNoteTab,
  updateHubWorkspaceTabTitle,
} from "./hub-workspace-tabs"

/**
 * Hub 共享笔记主阅读区视图：
 * - 打开已有笔记默认进入 Markdown 预览态，顶栏一键切换编辑态；
 * - 新建笔记默认进入编辑态，保存后自动切到新笔记 Tab；
 * - 保留乐观锁冲突检测、离线只读保护与 R17 切域清理。
 */
export function HubSharedNoteViewer({ tab }: { tab: HubNoteWorkspaceTab }) {
  const t = useTranslations("HubSync")
  const isNew = tab.noteId === null
  const {
    status,
    canWrite,
    headers,
    staleNoteIds,
    acknowledgeNoteRefresh,
    loadNote,
    createNote,
    updateNote,
    deleteNote,
  } = useSharedKnowledge(null)

  const [detail, setDetail] = useState<SharedNoteDetail | null>(null)
  const [editing, setEditing] = useState<boolean>(isNew)
  const [title, setTitle] = useState("")
  const [folder, setFolder] = useState("")
  const [tagsRaw, setTagsRaw] = useState("")
  const [markdown, setMarkdown] = useState("")
  const [loading, setLoading] = useState(!isNew)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflictRev, setConflictRev] = useState<number | null>(null)

  // R17：切域 / 换凭据 / 退网 / 撤权时清理所有已打开的 Hub Tab，防止串域残留。
  const sessionKey = getHubSessionKey(status)
  const sessionKeyRef = useRef(sessionKey)
  const loadSeqRef = useRef(0)
  useEffect(() => {
    if (sessionKeyRef.current !== sessionKey) {
      sessionKeyRef.current = sessionKey
      loadSeqRef.current += 1
      closeAllHubWorkspaceTabs()
    }
  }, [sessionKey])

  const syncFormFromDetail = useCallback((next: SharedNoteDetail) => {
    setTitle(next.summary.title)
    setFolder(next.summary.folder ?? "")
    setTagsRaw(next.summary.tags.join(", "))
    setMarkdown(next.body.markdown)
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
          seq !== loadSeqRef.current ||
          reqSession !== sessionKeyRef.current
        ) {
          return
        }
        setDetail(loaded)
        if (loaded) {
          syncFormFromDetail(loaded)
          acknowledgeNoteRefresh(noteId)
          updateHubWorkspaceTabTitle(tab.id, loaded.summary.title)
        }
      } catch (err) {
        if (seq === loadSeqRef.current) {
          setError(toErrorMessage(err))
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false)
        }
      }
    },
    [acknowledgeNoteRefresh, loadNote, syncFormFromDetail, tab.id]
  )

  useEffect(() => {
    if (tab.noteId) {
      void fetchNote(tab.noteId)
    }
  }, [fetchNote, tab.noteId])

  const handleSave = useCallback(async () => {
    if (!canWrite || busy || !title.trim()) return
    const tags = tagsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      if (isNew) {
        const res = await createNote({
          title,
          folder: folder.trim() || null,
          tags,
          markdown,
        })
        if (res.status === "applied") {
          openHubNoteTab(res.header.id, title.trim())
          closeHubWorkspaceTab(tab.id)
        } else {
          setConflictRev(res.conflict.current_rev)
        }
      } else if (detail) {
        const res = await updateNote({
          id: detail.summary.id,
          baseRev: detail.summary.revision,
          title,
          folder: folder.trim() || null,
          tags,
          markdown,
          baseMeta: detail.rawMeta,
          baseBody: detail.rawBody,
        })
        if (res.status === "applied") {
          setEditing(false)
          await fetchNote(res.header.id)
        } else {
          setConflictRev(res.conflict.current_rev)
        }
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }, [
    busy,
    canWrite,
    createNote,
    detail,
    fetchNote,
    folder,
    isNew,
    markdown,
    tab.id,
    tagsRaw,
    title,
    updateNote,
  ])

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
      if (res.status === "applied") {
        closeHubWorkspaceTab(tab.id)
      } else {
        setConflictRev(res.conflict.current_rev)
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }, [busy, canWrite, deleteNote, detail, tab.id])

  const handleCancelEdit = useCallback(() => {
    if (isNew) {
      closeHubWorkspaceTab(tab.id)
      return
    }
    if (detail) {
      syncFormFromDetail(detail)
    }
    setConflictRev(null)
    setError(null)
    setEditing(false)
  }, [detail, isNew, syncFormFromDetail, tab.id])

  const freshness = detail
    ? evaluateNoteDetailFreshness(detail, headers, staleNoteIds)
    : "fresh"

  const displayTags = detail?.summary.tags ?? []

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {!isNew && canWrite ? (
        <FileTabButton
          icon={editing ? Eye : Pencil}
          label={editing ? t("preview") : t("edit")}
          pressed={editing}
          onClick={() => {
            if (editing && detail) {
              setEditing(false)
            } else {
              setEditing(true)
            }
          }}
        />
      ) : null}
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
          {!canWrite ? (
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
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          <RefreshCw className="mr-1.5 size-3.5 animate-spin" />
        </div>
      ) : editing ? (
        <div
          className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-3 overflow-y-auto px-6 py-5"
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "s") {
              event.preventDefault()
              void handleSave()
            }
          }}
        >
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("titlePlaceholder")}
            disabled={!canWrite || busy}
            className="h-10 text-base font-semibold"
          />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Input
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              placeholder={t("folderPlaceholder")}
              disabled={!canWrite || busy}
              className="h-8 text-xs"
            />
            <Input
              value={tagsRaw}
              onChange={(e) => setTagsRaw(e.target.value)}
              placeholder={t("tagsPlaceholder")}
              disabled={!canWrite || busy}
              className="h-8 text-xs"
            />
          </div>
          <textarea
            value={markdown}
            onChange={(e) => setMarkdown(e.target.value)}
            placeholder={t("markdownPlaceholder")}
            disabled={!canWrite || busy}
            className="min-h-[24rem] flex-1 resize-none rounded-md border border-input bg-background p-3 font-mono text-sm leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
          />
          <div className="flex shrink-0 items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={handleCancelEdit}
            >
              {t("cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canWrite || busy || !title.trim()}
              onClick={() => void handleSave()}
            >
              <Save className="mr-1.5 size-3.5" />
              {t("save")}
            </Button>
          </div>
        </div>
      ) : detail ? (
        <article className="mx-auto min-h-0 w-full max-w-3xl flex-1 overflow-y-auto px-6 py-6">
          <header className="mb-5 space-y-2 border-b border-border/60 pb-4">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              {detail.summary.title}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {detail.summary.folder ? (
                <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5">
                  <Folder className="size-3" />
                  {detail.summary.folder}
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
              <span
                className={cn(
                  "ml-auto font-mono text-[0.6875rem] text-muted-foreground/80"
                )}
              >
                v{detail.summary.revision}
              </span>
            </div>
          </header>
          <div className="prose prose-sm dark:prose-invert max-w-none">
            <MessageResponse>{detail.body.markdown}</MessageResponse>
          </div>
        </article>
      ) : null}
    </div>
  )
}
