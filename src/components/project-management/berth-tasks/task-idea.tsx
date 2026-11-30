"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import { type BerthTaskView, saveTask } from "@/lib/agent/berth-tasks"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import { paragraphsOf, paragraphVersions, sectionOf } from "./task-state"

/** 版本时间（UTC 的 RFC 3339）按本地时区显示成 `MM-DD`。 */
function shortDate(at: string) {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return at.slice(5, 10)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 「我的想法」：只有用户改。平时像文档一样分段显示（最新一版新加的段落左侧标出来），点一下就地编辑，
 * 保存记成新的一版（后端追加到想法历史）。版本列表收在标题旁，选中一版时高亮它带来的段落，
 * 并通知计划区只突出出自这一版的步骤。
 */
export function TaskIdea({
  folderId,
  view,
  editable,
  focusVersion,
  onFocusVersion,
  onSaved,
}: {
  folderId: number
  view: BerthTaskView
  editable: boolean
  focusVersion: number | null
  onFocusVersion: (version: number | null) => void
  onSaved: () => unknown
}) {
  const t = useTranslations("BerthTasks.idea")
  const saved = sectionOf(view.prdText, "我的想法") ?? ""
  const history = view.ideaHistory ?? []
  const latest = history[history.length - 1]
  const [draft, setDraft] = useState<string | null>(null)
  const [base, setBase] = useState(saved)
  const [saving, setSaving] = useState(false)
  const [versionsOpen, setVersionsOpen] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)

  // 编辑时文本框跟着内容长高，看起来还是一篇文档。
  useEffect(() => {
    const element = area.current
    if (!element) return
    element.style.height = "auto"
    element.style.height = `${element.scrollHeight}px`
  }, [draft])

  const editing = draft !== null
  const dirty = editing && draft.trim() !== base.trim()
  const startEditing = () => {
    if (!editable || editing) return
    setBase(saved)
    setDraft(saved)
  }
  const save = async () => {
    if (draft === null) return
    setSaving(true)
    try {
      const response = await saveTask(folderId, view.taskDirName, {
        idea: draft,
        baseIdea: base,
      })
      if (!response.ok) return void toast.error(response.error.message)
      setDraft(null)
      await onSaved()
    } catch (cause) {
      toast.error(String(cause))
    } finally {
      setSaving(false)
    }
  }

  const paragraphs = paragraphVersions(saved, history)
  const newest = latest?.v ?? 0
  const nextVersion = Math.max(newest, saved.trim() ? 1 : 0) + 1
  const label = latest
    ? t("version", { v: latest.v, date: shortDate(latest.at) })
    : null

  return (
    <section>
      <div className="mb-2 flex items-center gap-2.5 text-xs">
        <h2 className="text-[13px] font-semibold text-chart-3">{t("title")}</h2>
        {label ? (
          <button
            type="button"
            aria-expanded={versionsOpen}
            className="flex items-center gap-0.5 rounded-full bg-muted px-2 py-px text-[11px] text-muted-foreground hover:text-foreground"
            onClick={() => {
              setVersionsOpen(!versionsOpen)
              if (versionsOpen) onFocusVersion(null)
            }}
          >
            {label}
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "size-3 transition-transform",
                versionsOpen && "rotate-180"
              )}
            />
          </button>
        ) : null}
        <span className="text-muted-foreground">{t("ownerHint")}</span>
        {editing ? (
          <span className="ml-auto flex items-center gap-1.5">
            {dirty ? (
              <span className="text-muted-foreground">{t("changed")}</span>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              onClick={() => setDraft(null)}
            >
              {dirty ? t("revert") : t("done")}
            </Button>
            {dirty ? (
              <Button
                size="sm"
                className="h-6 px-2 text-[11px]"
                disabled={saving}
                onClick={() => void save()}
              >
                {t("saveAs", { v: nextVersion })}
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>

      <div
        className={cn("grid gap-6", versionsOpen && "grid-cols-[1fr_13rem]")}
      >
        {editing ? (
          <textarea
            ref={area}
            autoFocus
            value={draft}
            aria-label={t("title")}
            className="w-full resize-none rounded-r-md border-l-2 border-chart-3 bg-chart-3/5 py-1 pl-4 pr-2 text-[15px] leading-[1.85] outline-none"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !dirty) setDraft(null)
              if (event.key === "s" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                if (dirty) void save()
              }
            }}
          />
        ) : (
          <div
            role={editable ? "button" : undefined}
            tabIndex={editable ? 0 : undefined}
            title={editable ? t("clickToEdit") : undefined}
            className={cn(
              "space-y-2.5 rounded-r-md border-l-2 border-chart-3/50 py-1 pl-4 pr-2 text-[15px] leading-[1.85]",
              editable && "cursor-text hover:bg-foreground/[0.025]"
            )}
            onClick={startEditing}
            onKeyDown={(event) => {
              if (event.key === "Enter") startEditing()
            }}
          >
            {paragraphs.length ? (
              paragraphs.map((paragraph, index) => (
                <p
                  key={index}
                  className={cn(
                    "relative whitespace-pre-wrap rounded-sm",
                    focusVersion != null &&
                      paragraph.v === focusVersion &&
                      "bg-chart-3/15"
                  )}
                >
                  {newest > 1 && paragraph.v === newest ? (
                    <span className="absolute -left-4 top-1.5 -translate-x-full whitespace-nowrap pr-2 text-[10px] leading-none text-chart-2">
                      {t("added", { v: paragraph.v })}
                    </span>
                  ) : null}
                  {paragraph.text}
                </p>
              ))
            ) : (
              <p className="text-muted-foreground">{t("empty")}</p>
            )}
          </div>
        )}

        {versionsOpen ? (
          <ol className="space-y-0.5 border-l border-border pl-3 text-xs">
            {[...history].reverse().map((version, index, list) => {
              const previous = list[index + 1]
              const added = paragraphsOf(version.text).filter(
                (paragraph) =>
                  !previous || !paragraphsOf(previous.text).includes(paragraph)
              )
              const steps = view.steps.filter((step) => step.from === version.v)
              const active = focusVersion === version.v
              return (
                <li key={version.v}>
                  <button
                    type="button"
                    className={cn(
                      "grid w-full grid-cols-[1.75rem_1fr_auto] gap-x-1.5 rounded px-1.5 py-1 text-left hover:bg-accent/60",
                      active && "bg-chart-3/15 hover:bg-chart-3/15"
                    )}
                    onClick={() => onFocusVersion(active ? null : version.v)}
                  >
                    <span className="font-mono text-[11px] font-semibold text-chart-3">
                      v{version.v}
                    </span>
                    <span className="truncate">
                      {added[0] ?? t("noChange")}
                    </span>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {shortDate(version.at)}
                    </span>
                    {steps.length ? (
                      <span className="col-start-2 col-end-4 text-[11px] text-muted-foreground">
                        → {steps.map((step) => step.id).join(" ")}
                      </span>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ol>
        ) : null}
      </div>
    </section>
  )
}
