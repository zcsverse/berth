"use client"

import { useCallback, useEffect, useState } from "react"
import { Plus, Trash2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { toErrorMessage } from "@/lib/app-error"
import { EXPERT_MEMORY_TOPIC, useDataReload } from "@/lib/data-watch"
import { toast } from "@/lib/notify"
import { confirmDialog } from "@/lib/platform"
import { call } from "./expert-catalog"

/** 一条专家记忆：Agent 能读到的就是这些。`seed` 是预置的，只读。 */
export interface MemoryEntry {
  name: string
  source: "seed" | "learned"
  description: string
  body: string
}

/** 这个专家的记忆；还没读到为 null。 */
export function useExpertMemory(expertId: string) {
  const [entries, setEntries] = useState<MemoryEntry[] | null>(null)
  const reload = useCallback(
    () =>
      call<MemoryEntry[]>("expert.memoryList", { id: expertId }).then(
        setEntries
      ),
    [expertId]
  )
  useEffect(() => {
    reload().catch((cause: unknown) => toast.error(toErrorMessage(cause)))
  }, [reload])
  useDataReload(EXPERT_MEMORY_TOPIC, reload)
  return { entries, reload }
}

/**
 * 专家记忆：列表就是 Agent 能读到的全部，点一条进去改。保存即生效（下次启动进索引），
 * 不跟专家表一起保存。跨项目共用，只跟某个项目有关的不放这里。
 */
export function ExpertMemory({
  expertId,
  entries,
  reload,
}: {
  expertId: string
  entries: MemoryEntry[]
  reload: () => Promise<void>
}) {
  const t = useTranslations("ExpertsSettings.memory")
  const [editing, setEditing] = useState<MemoryEntry | null>(null)
  const [saving, setSaving] = useState(false)
  /** 正在改的是已有的哪条；新建为 undefined。 */
  const [origin, setOrigin] = useState<MemoryEntry | undefined>()

  const edit = (entry: MemoryEntry | null, from?: MemoryEntry) => {
    setEditing(entry)
    setOrigin(from)
  }
  const run = async (method: string, params: Record<string, unknown>) => {
    setSaving(true)
    try {
      await call(method, { id: expertId, ...params })
      await reload()
      edit(null)
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  const heading = (
    <h3 className="text-xs font-medium text-muted-foreground">{t("title")}</h3>
  )
  if (!editing)
    return (
      <section>
        <div className="flex h-10 items-center justify-between border-b border-border/60">
          {heading}
          <Button
            size="sm"
            variant="ghost"
            className="h-7 text-xs"
            aria-label={`${t("create")} ${t("title")}`}
            onClick={() =>
              edit({ name: "", source: "learned", description: "", body: "" })
            }
          >
            <Plus className="mr-1 size-3.5" />
            {t("create")}
          </Button>
        </div>
        <ul>
          {entries.map((entry) => (
            <li key={entry.name} className="border-b border-border/60">
              <button
                type="button"
                onClick={() => edit(entry, entry)}
                className="flex min-h-11 w-full items-center gap-3 rounded-sm py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px]">
                    {entry.name}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {entry.description}
                  </span>
                </span>
                {entry.source === "seed" ? (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t("seed")}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      </section>
    )

  const readonly = editing.source === "seed"
  const field = (label: string, control: React.ReactNode) => (
    <label className="block space-y-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      {control}
    </label>
  )
  return (
    <section className="space-y-3">
      <div className="flex h-10 items-center border-b border-border/60">
        {heading}
      </div>
      {field(
        t("name"),
        <Input
          value={editing.name}
          disabled={Boolean(origin)}
          placeholder={t("namePlaceholder")}
          onChange={(event) =>
            setEditing({ ...editing, name: event.target.value })
          }
        />
      )}
      {field(
        t("description"),
        <Input
          value={editing.description}
          disabled={readonly}
          onChange={(event) =>
            setEditing({ ...editing, description: event.target.value })
          }
        />
      )}
      {field(
        t("body"),
        <Textarea
          className="min-h-64 font-mono text-xs"
          value={editing.body}
          disabled={readonly}
          onChange={(event) =>
            setEditing({ ...editing, body: event.target.value })
          }
        />
      )}
      <div className="flex items-center gap-2">
        {readonly ? (
          <Button
            size="sm"
            onClick={() => setEditing({ ...editing, source: "learned" })}
          >
            {t("override")}
          </Button>
        ) : (
          <Button
            size="sm"
            disabled={saving || !editing.name.trim()}
            onClick={() =>
              void run("expert.memorySave", {
                name: editing.name.trim(),
                description: editing.description,
                body: editing.body,
              })
            }
          >
            {t("save")}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => edit(null)}>
          {t("cancel")}
        </Button>
        {origin?.source === "learned" ? (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto text-destructive"
            disabled={saving}
            onClick={async () => {
              if (
                await confirmDialog(t("deleteConfirm", { name: origin.name }))
              )
                await run("expert.memoryDelete", { name: origin.name })
            }}
          >
            <Trash2 className="mr-1.5 size-3.5" />
            {t("delete")}
          </Button>
        ) : null}
      </div>
    </section>
  )
}
