"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Plus, RefreshCw, Save, Trash2 } from "lucide-react"
import { getHubSessionKey } from "@/lib/transport"
import {
  evaluateNoteDetailFreshness,
  useSharedKnowledge,
  type SharedNoteDetail,
} from "@/lib/hub-knowledge"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"

/**
 * Hub 显式共享笔记侧栏视图（本地轻量目录瞬时筛选、点开按需读正文、在线乐观锁编辑与冲突刷新）。
 */
export function HubSharedKnowledgeView() {
  const t = useTranslations("HubSync")
  const [query, setQuery] = useState("")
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
    refresh,
  } = useSharedKnowledge(query ? { query } : null)

  const [selected, setSelected] = useState<SharedNoteDetail | null>(null)
  const [creating, setCreating] = useState(false)
  const [title, setTitle] = useState("")
  const [folder, setFolder] = useState("")
  const [tagsRaw, setTagsRaw] = useState("")
  const [markdown, setMarkdown] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflictRev, setConflictRev] = useState<number | null>(null)

  // R17：覆盖不透明 sessionGeneration，切域 / 同地址换凭据 / 退网 / 撤权时立即清理已打开的旧详情。
  const sessionKey = getHubSessionKey(status)
  const sessionKeyRef = useRef(sessionKey)
  const openReqSeqRef = useRef(0)
  useEffect(() => {
    sessionKeyRef.current = sessionKey
    openReqSeqRef.current += 1
  }, [sessionKey])

  const [lastSessionKey, setLastSessionKey] = useState(sessionKey)
  if (lastSessionKey !== sessionKey) {
    setLastSessionKey(sessionKey)
    if (selected || creating) {
      setSelected(null)
      setCreating(false)
      setConflictRev(null)
      setError(null)
    }
  }

  const openNote = async (id: string) => {
    const reqSeq = ++openReqSeqRef.current
    const reqSession = sessionKeyRef.current
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      const detail = await loadNote(id)
      // R16/R17：若期间快速切换了目标或发生了切域，丢弃迟到正文响应，绝不覆盖新目标。
      if (
        reqSeq !== openReqSeqRef.current ||
        reqSession !== sessionKeyRef.current
      ) {
        return
      }
      setSelected(detail)
      setCreating(false)
      if (detail) {
        setTitle(detail.summary.title)
        setFolder(detail.summary.folder ?? "")
        setTagsRaw(detail.summary.tags.join(", "))
        setMarkdown(detail.body.markdown)
        acknowledgeNoteRefresh(id)
      }
    } catch (err) {
      if (reqSeq === openReqSeqRef.current) {
        setError(toErrorMessage(err))
      }
    } finally {
      if (reqSeq === openReqSeqRef.current) {
        setBusy(false)
      }
    }
  }

  const startCreate = () => {
    openReqSeqRef.current += 1
    setSelected(null)
    setCreating(true)
    setTitle("")
    setFolder("")
    setTagsRaw("")
    setMarkdown("")
    setError(null)
    setConflictRev(null)
  }

  const handleSave = async () => {
    if (!title.trim()) return
    const tags = tagsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      if (creating) {
        const res = await createNote({
          title,
          folder: folder.trim() || null,
          tags,
          markdown,
        })
        if (res.status === "applied") {
          setCreating(false)
          await openNote(res.header.id)
        } else {
          setConflictRev(res.conflict.current_rev)
        }
      } else if (selected) {
        const res = await updateNote({
          id: selected.summary.id,
          baseRev: selected.summary.revision,
          title,
          folder: folder.trim() || null,
          tags,
          markdown,
          baseMeta: selected.rawMeta,
          baseBody: selected.rawBody,
        })
        if (res.status === "applied") {
          await openNote(res.header.id)
        } else {
          // 冲突时仅提示并保留用户当前未保存编辑内容。
          setConflictRev(res.conflict.current_rev)
        }
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async () => {
    if (!selected) return
    setBusy(true)
    setError(null)
    setConflictRev(null)
    try {
      const res = await deleteNote({
        id: selected.summary.id,
        baseRev: selected.summary.revision,
      })
      if (res.status === "applied") {
        setSelected(null)
      } else {
        setConflictRev(res.conflict.current_rev)
      }
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const freshness = creating
    ? "fresh"
    : evaluateNoteDetailFreshness(selected, headers, staleNoteIds)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 border-b border-border/60 px-2.5 py-1.5">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchPlaceholder")}
          className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground"
        />
        <button
          type="button"
          disabled={!canWrite || busy}
          onClick={startCreate}
          aria-label={t("create")}
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-background text-foreground hover:bg-accent disabled:opacity-40"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void refresh()
              .catch((err) => setError(toErrorMessage(err)))
              .finally(() => setBusy(false))
          }}
          aria-label={t("refresh")}
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <RefreshCw className="h-3 w-3" />
        </button>
      </div>

      {status && !status.online ? (
        <div className="border-b border-border/50 px-2.5 py-1 text-[10px] text-muted-foreground">
          {t("offline")} · {t("readonly")}
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="mx-2.5 mt-2 rounded border border-destructive/30 bg-destructive/5 px-2 py-1 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      <ul className="min-h-0 flex-1 divide-y divide-border/50 overflow-auto">
        {notes.map((note) => {
          const active = selected?.summary.id === note.id && !creating
          return (
            <li key={note.id}>
              <button
                type="button"
                onClick={() => void openNote(note.id)}
                className={cn(
                  "flex w-full flex-col gap-0.5 px-2.5 py-1.5 text-left text-xs hover:bg-accent/60",
                  active && "bg-accent text-foreground"
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-foreground">
                    {note.title}
                  </span>
                  {note.folder ? (
                    <span className="shrink-0 truncate text-[10px] text-muted-foreground">
                      {note.folder}
                    </span>
                  ) : null}
                </div>
                {note.excerpt ? (
                  <span className="truncate text-[11px] text-muted-foreground">
                    {note.excerpt}
                  </span>
                ) : null}
              </button>
            </li>
          )
        })}
      </ul>

      {creating || selected ? (
        <div className="flex max-h-[58%] shrink-0 flex-col gap-1.5 overflow-auto border-t border-border/60 p-2.5">
          {conflictRev !== null || freshness !== "fresh" ? (
            <div className="flex items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs">
              <span>
                {conflictRev !== null
                  ? t("conflict", { rev: conflictRev })
                  : freshness === "deleted"
                    ? t("deletedRemotely")
                    : t("stale")}
              </span>
              {selected && freshness !== "deleted" ? (
                <button
                  type="button"
                  onClick={() => void openNote(selected.summary.id)}
                  className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] hover:bg-accent"
                >
                  {t("reload")}
                </button>
              ) : null}
            </div>
          ) : null}

          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("titlePlaceholder")}
            disabled={!canWrite || busy}
            className="h-7 rounded border border-border bg-background px-2 text-xs text-foreground disabled:opacity-60"
          />
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              placeholder={t("folderPlaceholder")}
              disabled={!canWrite || busy}
              className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground disabled:opacity-60"
            />
            <input
              type="text"
              value={tagsRaw}
              onChange={(e) => setTagsRaw(e.target.value)}
              placeholder={t("tagsPlaceholder")}
              disabled={!canWrite || busy}
              className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground disabled:opacity-60"
            />
          </div>
          <textarea
            value={markdown}
            onChange={(e) => setMarkdown(e.target.value)}
            placeholder={t("markdownPlaceholder")}
            disabled={!canWrite || busy}
            className="min-h-[120px] resize-y rounded border border-border bg-background p-2 font-mono text-xs text-foreground disabled:opacity-60"
          />
          <div className="flex items-center justify-between gap-2">
            {selected && !creating ? (
              <button
                type="button"
                disabled={!canWrite || busy}
                onClick={() => void handleDelete()}
                className="inline-flex h-7 items-center gap-1 rounded px-2 text-xs text-destructive hover:bg-accent disabled:opacity-40"
              >
                <Trash2 className="h-3 w-3" />
                {t("delete")}
              </button>
            ) : (
              <span />
            )}
            <button
              type="button"
              disabled={!canWrite || busy || !title.trim()}
              onClick={() => void handleSave()}
              className="inline-flex h-7 items-center gap-1 rounded border border-border bg-primary px-2.5 text-xs text-primary-foreground disabled:opacity-40"
            >
              <Save className="h-3 w-3" />
              {t("save")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
