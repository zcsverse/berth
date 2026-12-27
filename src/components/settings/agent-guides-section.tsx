"use client"

import { useCallback, useEffect, useState } from "react"
import { ChevronRight, MessageSquareText } from "lucide-react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Textarea } from "@/components/ui/textarea"
import { toErrorMessage } from "@/lib/app-error"
import { EXPERTS_TOPIC, useDataReload } from "@/lib/data-watch"
import { toast } from "@/lib/notify"
import { confirmDialog } from "@/lib/platform"
import { hubAssetsState } from "@/lib/transport"
import {
  listAgentGuides,
  saveAgentGuide,
  type AgentGuide,
} from "@/lib/transport/agent-guides"

const GROUPS = [
  { kind: "rules", labelKey: "rules" },
  { kind: "topic", labelKey: "topics" },
  { kind: "tool", labelKey: "tools" },
] as const

/** 设置 → 通用 → Agent 说明：看默认的，写自己的；新会话生效，入网后随 Hub 同步。 */
export function AgentGuidesSection() {
  const t = useTranslations("AgentGuides")
  const tSections = useTranslations("SettingsShell.sections")
  const [guides, setGuides] = useState<AgentGuide[]>([])
  const [canEdit, setCanEdit] = useState(false)

  const reload = useCallback(
    () =>
      Promise.all([listAgentGuides(), hubAssetsState()]).then(
        ([next, hub]) => {
          setGuides(next)
          setCanEdit(hub.canEdit)
        },
        (error: unknown) => {
          toast.error(toErrorMessage(error))
        }
      ),
    []
  )
  useEffect(() => {
    void reload()
  }, [reload])
  useDataReload(EXPERTS_TOPIC, reload)

  return (
    <section className="space-y-4 rounded-xl border bg-card p-4">
      <div className="flex items-center gap-2">
        <MessageSquareText className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold">{tSections("agentGuides")}</h2>
      </div>
      {guides.length > 0 &&
        GROUPS.map(({ kind, labelKey }) => (
          <div key={kind} className="space-y-1">
            <h3 className="text-xs font-medium text-muted-foreground">
              {t(labelKey)}
            </h3>
            <div className="divide-y divide-border/50">
              {guides
                .filter((guide) => guide.kind === kind)
                .map((guide) => (
                  <GuideRow
                    key={guide.id}
                    guide={guide}
                    canEdit={canEdit}
                    onSaved={reload}
                  />
                ))}
            </div>
          </div>
        ))}
    </section>
  )
}

function GuideRow({
  guide,
  canEdit,
  onSaved,
}: {
  guide: AgentGuide
  canEdit: boolean
  onSaved: () => Promise<void>
}) {
  const t = useTranslations("AgentGuides")
  const tNames = useTranslations("AgentGuides.names")
  const [draft, setDraft] = useState<{ text: string; base: string } | null>(
    null
  )
  const [saving, setSaving] = useState(false)
  const name = tNames.has(guide.id as never)
    ? tNames(guide.id as never)
    : guide.id
  // 工具的说明是整段换掉，直接在默认的上面改。
  const shown = guide.text || (guide.kind === "tool" ? guide.default : "")
  const showDefault = guide.default && (guide.kind !== "tool" || guide.text)

  const save = async (text: string, base: string) => {
    if (base !== guide.text) {
      toast.error(t("changedElsewhere"))
      return
    }
    setSaving(true)
    try {
      await saveAgentGuide(guide.id, text, base)
      await onSaved()
      setDraft(null)
    } catch (error) {
      toast.error(toErrorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex min-h-9 w-full items-center gap-2 py-1.5 text-left text-sm hover:bg-muted/50">
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {guide.text && <Badge variant="secondary">{t("edited")}</Badge>}
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 pb-3 pl-6">
        {showDefault && (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">{t("default")}</p>
            <pre className="max-h-60 overflow-auto rounded-md border bg-muted/30 p-2 font-mono text-xs break-words whitespace-pre-wrap">
              {guide.default}
            </pre>
          </div>
        )}
        {(canEdit || guide.text) && (
          <Textarea
            aria-label={t("own", { name })}
            className="min-h-24 font-mono text-xs"
            readOnly={!canEdit || saving}
            value={draft?.text ?? shown}
            onChange={(event) =>
              setDraft({
                text: event.target.value,
                base: draft?.base ?? guide.text,
              })
            }
          />
        )}
        {canEdit && (draft || guide.text) && (
          <div className="flex justify-end gap-2">
            {guide.text && (
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={async () => {
                  if (await confirmDialog(t("restoreConfirm", { name })))
                    await save("", guide.text)
                }}
              >
                {t("restore")}
              </Button>
            )}
            {draft && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={() => setDraft(null)}
                >
                  {t("discard")}
                </Button>
                <Button
                  size="sm"
                  disabled={saving}
                  onClick={() => void save(draft.text, draft.base)}
                >
                  {t("save")}
                </Button>
              </>
            )}
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
