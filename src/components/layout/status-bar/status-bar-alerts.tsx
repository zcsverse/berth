"use client"

import { useState } from "react"
import { Bell, CircleAlert, Info, TriangleAlert, X, Trash2 } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  useAppUiStore,
  type AlertLevel,
  type AlertAction,
} from "@/stores/app-ui-store"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"
import { openUrl } from "@/lib/platform"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { requestAgentLaunch } from "@/stores/agent-launch-store"
import { AGENT_LABELS, type AgentType } from "@/lib/types"

const KNOWN_AGENT_TYPES = new Set<AgentType>(
  Object.keys(AGENT_LABELS) as AgentType[]
)

function parseAgentType(value: unknown): AgentType | null {
  if (typeof value !== "string") return null
  return KNOWN_AGENT_TYPES.has(value as AgentType) ? (value as AgentType) : null
}

function parseOpenAgentsSettingsPayload(payload: string): {
  agentType: AgentType | null
} {
  const normalized = payload.trim()
  if (!normalized || normalized === "agents") {
    return { agentType: null }
  }

  try {
    const parsed = JSON.parse(normalized)
    if (!parsed || typeof parsed !== "object") {
      return { agentType: null }
    }
    return {
      agentType: parseAgentType(
        (parsed as { agentType?: unknown }).agentType ?? null
      ),
    }
  } catch {
    return { agentType: null }
  }
}

function AlertLevelIcon({ level }: { level: AlertLevel }) {
  if (level === "info") {
    return <Info className="mt-0.5 size-3.5 shrink-0 text-info" />
  }
  if (level === "error") {
    return <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive" />
  }
  return <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
}

function AlertActionButton({ action }: { action: AlertAction }) {
  const { activeFolder } = useActiveFolder()

  const handleClick = async () => {
    if ("run" in action) {
      action.run()
      return
    }
    switch (action.kind) {
      case "open_url":
        await openUrl(action.payload)
        break
      case "open_agents_settings": {
        // 智能体管理入口：新建会话菜单，而不是设置窗
        if (!activeFolder) break
        const agentType = parseOpenAgentsSettingsPayload(
          action.payload
        ).agentType
        requestAgentLaunch({
          folderId: activeFolder.id,
          workingDirectory: activeFolder.path,
          preferredAgentType: agentType,
        })
        break
      }
    }
  }

  return (
    <button
      onClick={handleClick}
      className="text-[10px] px-1.5 py-0.5 rounded bg-accent hover:bg-accent/80 text-accent-foreground transition-colors"
    >
      {action.label}
    </button>
  )
}

/**
 * 告警入口：桌面在活动栏底部，列表从右侧弹出；手机上侧栏是抽屉，入口在状态栏，列表从底部弹出。
 */
export function StatusBarAlerts({
  className,
}: {
  className?: string
} = {}) {
  const t = useTranslations("Folder.statusBar.alerts")
  const isMobile = useIsMobile()
  const [sheetOpen, setSheetOpen] = useState(false)
  const alerts = useAppUiStore((state) => state.alerts)
  const hasAlerts = alerts.length > 0
  // 只有错误 / 警告标红；普通提示只显示条数。
  const hasProblems = alerts.some((alert) => alert.level !== "info")
  const dismissAlert = useAppUiStore((state) => state.dismissAlert)
  const clearAll = useAppUiStore((state) => state.clearAlerts)

  const label = hasAlerts ? `${t("title")} ${alerts.length}` : t("title")

  const body = (
    <>
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-medium">{t("title")}</span>
        {alerts.some((alert) => !alert.pending) && (
          <button
            type="button"
            onClick={clearAll}
            title={t("clearAll")}
            aria-label={t("clearAll")}
            className="text-muted-foreground hover:text-foreground transition-colors"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        )}
      </div>
      {!hasAlerts ? (
        <div className="text-xs text-muted-foreground py-2">{t("empty")}</div>
      ) : (
        <div className="space-y-2 max-h-[55vh] md:max-h-56 overflow-y-auto">
          {alerts.map((alert) => (
            <div
              key={alert.id}
              className="flex items-start gap-2 text-xs group"
            >
              <AlertLevelIcon level={alert.level} />
              <div className="flex-1 min-w-0">
                <div className="break-words">{alert.message}</div>
                {alert.detail && (
                  <div className="text-xs text-foreground/80 mt-0.5 break-all whitespace-pre-wrap font-mono">
                    {alert.detail}
                  </div>
                )}
                {alert.actions && alert.actions.length > 0 && (
                  <div className="flex items-center gap-1 mt-1">
                    {alert.actions.map((action, i) => (
                      <AlertActionButton key={i} action={action} />
                    ))}
                  </div>
                )}
              </div>
              {alert.pending ? null : (
                <button
                  type="button"
                  onClick={() => dismissAlert(alert.id)}
                  title={t("dismiss")}
                  aria-label={t("dismiss")}
                  className="shrink-0 opacity-0 [@media(hover:none)]:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-foreground transition-opacity"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  )

  // 移动端用全宽底部抽屉展示告警，避免桌面 w-96 Popover 溢出小屏。
  if (isMobile) {
    return (
      <>
        <button
          type="button"
          className={cn(
            "flex h-full shrink-0 items-center gap-1.5 transition-colors",
            hasProblems
              ? "text-destructive"
              : "text-muted-foreground hover:text-foreground",
            className
          )}
          title={t("title")}
          aria-label={label}
          onClick={() => setSheetOpen(true)}
        >
          <Bell className="size-4 shrink-0" />
          {hasAlerts ? (
            <span className="text-[11px] font-semibold tabular-nums">
              {alerts.length}
            </span>
          ) : null}
        </button>
        <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
          <SheetContent
            side="bottom"
            data-berth-status-alerts-content
            className="p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
          >
            <SheetTitle className="sr-only">{t("title")}</SheetTitle>
            {body}
          </SheetContent>
        </Sheet>
      </>
    )
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={cn(
            "relative text-muted-foreground aria-expanded:bg-foreground/10 aria-expanded:text-foreground",
            className
          )}
          title={t("title")}
          aria-label={label}
        >
          <Bell className="size-[1.125rem]" />
          {hasAlerts ? (
            <span
              data-alert-badge={hasProblems ? "problem" : "info"}
              className={cn(
                "absolute top-0.5 right-0.5 min-w-3.5 rounded-full px-[3px] text-center text-[9.5px] leading-[14px] font-semibold tabular-nums ring-2 ring-sidebar",
                hasProblems
                  ? "bg-destructive text-background"
                  : "bg-muted-foreground text-background"
              )}
            >
              {alerts.length}
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        data-berth-status-alerts-content
        side="right"
        align="end"
        className="w-96 gap-0 p-3"
      >
        {body}
      </PopoverContent>
    </Popover>
  )
}
