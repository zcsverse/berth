"use client"

import {
  Bookmark,
  Check,
  Copy,
  Loader2,
  Settings2,
  Sparkles,
  Star,
  Volume2,
} from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"

export interface SelectionActionFooterAction {
  id: string
  title: string
  doneTitle?: string
  icon?: "bookmark" | "star" | "check" | "sparkles" | "volume"
  script: string
  input?: unknown
  done?: boolean
  repeatable?: boolean
  autoRun?: boolean
}

export type SelectionActionFooterStatus = "idle" | "running" | "done" | "error"

export type SelectionActionPanelState =
  | { status: "loading" }
  | {
      status: "done"
      text: string
      copyText: string
      meta?: string | null
      openSettings?: boolean
      actions?: SelectionActionFooterAction[]
      actionStates?: Record<string, SelectionActionFooterStatus>
    }
  | { status: "error"; message: string }

function renderFooterActionIcon(
  icon: SelectionActionFooterAction["icon"],
  status: SelectionActionFooterStatus
) {
  if (status === "running") {
    return <Loader2 className="size-3 animate-spin" />
  }
  if (status === "done") {
    return <Check className="size-3 text-emerald-500" />
  }
  switch (icon) {
    case "bookmark":
      return <Bookmark className="size-3" />
    case "star":
      return <Star className="size-3" />
    case "check":
      return <Check className="size-3" />
    case "sparkles":
      return <Sparkles className="size-3" />
    case "volume":
      return <Volume2 className="size-3" />
    default:
      return null
  }
}

export function SelectionActionPanel({
  state,
  hasSettings,
  onCopy,
  onRunFooterAction,
  onOpenSettings,
}: {
  state: SelectionActionPanelState
  hasSettings: boolean
  onCopy: () => void
  onRunFooterAction?: (action: SelectionActionFooterAction) => void
  onOpenSettings: () => void
}) {
  const t = useTranslations("Pointer")
  const showResult = state.status === "done" && state.text.trim().length > 0
  const showSettings =
    hasSettings && (state.status !== "done" || state.openSettings !== false)

  return (
    <div className="flex w-80 max-w-full flex-col px-3 pt-2.5 pb-2">
      <div
        className="max-h-52 overflow-y-auto py-0.5 text-[13px] leading-relaxed select-text"
        aria-live="polite"
      >
        {state.status === "loading" ? (
          <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin text-primary" />
            <span>{t("runningAction")}</span>
          </div>
        ) : null}
        {showResult && state.status === "done" ? (
          <p className="whitespace-pre-wrap break-words text-popover-foreground">
            {state.text}
          </p>
        ) : null}
        {state.status === "error" ? (
          <p className="py-1 text-xs text-destructive" role="alert">
            {state.message}
          </p>
        ) : null}
      </div>

      <div className="mt-2 flex items-center justify-between gap-1.5 border-t border-border/50 pt-2 text-xs">
        <div className="flex items-center gap-1.5 min-w-0">
          {state.status === "done" ? (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              className="h-6 cursor-pointer gap-1 px-2 text-xs font-medium shrink-0"
              onClick={onCopy}
            >
              <Copy className="size-3" />
              {t("copyResult")}
            </Button>
          ) : null}
          {state.status === "done" && state.actions?.length
            ? state.actions.map((action) => {
                const actionStatus: SelectionActionFooterStatus =
                  state.actionStates?.[action.id] ??
                  (action.done ? "done" : "idle")
                const isDone = actionStatus === "done"
                const isRunning = actionStatus === "running"
                const label =
                  isDone && action.doneTitle ? action.doneTitle : action.title
                return (
                  <Button
                    key={action.id}
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={isRunning || isDone}
                    className="h-6 cursor-pointer gap-1 px-2 text-xs font-medium shrink-0"
                    onClick={() => onRunFooterAction?.(action)}
                  >
                    {renderFooterActionIcon(action.icon, actionStatus)}
                    <span>{label}</span>
                  </Button>
                )
              })
            : null}
          {state.status === "done" && state.meta ? (
            <span className="text-muted-foreground/80 truncate text-[11px]">
              {state.meta}
            </span>
          ) : null}
        </div>
        {showSettings ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-6 cursor-pointer gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground shrink-0"
            onClick={onOpenSettings}
            title={t("pluginActionSettings")}
          >
            <Settings2 className="size-3" />
            <span>{t("pluginActionSettings")}</span>
          </Button>
        ) : null}
      </div>
    </div>
  )
}
