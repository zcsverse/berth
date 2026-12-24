"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import {
  CommandDialog,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { SessionIcon } from "./session-row"
import type { SidebarSession } from "./sidebar-sessions"

export interface SwitcherEntry {
  session: SidebarSession
  /** 所属项目（「项目 ⎇ 分支」），未归属为「未归属会话」 */
  project: string
}

/**
 * 会话切换器（`Ctrl+Space S`）：已按「最近用过 → 运行中 → 其余」排好，输入即按标题、项目、Agent 搜，
 * 回车切换。
 */
export function SessionSwitcher({
  open,
  onOpenChange,
  entries,
  onSelect,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  entries: readonly SwitcherEntry[]
  onSelect: (session: SidebarSession) => void
}) {
  const t = useTranslations("SidebarSessions")
  const [query, setQuery] = useState("")
  const q = query.trim().toLocaleLowerCase()
  const shown = q
    ? entries.filter((entry) =>
        [entry.session.title, entry.session.agentType, entry.project].some(
          (value) => value?.toLocaleLowerCase().includes(q)
        )
      )
    : entries
  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery("")
        onOpenChange(next)
      }}
      title={t("switcherTitle")}
      shouldFilter={false}
    >
      <CommandInput
        value={query}
        onValueChange={setQuery}
        placeholder={t("switcherPlaceholder")}
      />
      <CommandList>
        <CommandEmpty>{t("switcherEmpty")}</CommandEmpty>
        {shown.map(({ session, project }) => (
          <CommandItem
            key={session.id}
            data-agent-session={session.id}
            value={session.id}
            onSelect={() => {
              setQuery("")
              onOpenChange(false)
              onSelect(session)
            }}
            className="flex items-center gap-2"
          >
            <SessionIcon
              agentType={session.agentType}
              device={session.device}
            />
            <span className="min-w-0 flex-1 truncate">{session.title}</span>
            {session.dot === "attention" ? (
              <span className="shrink-0 text-xs text-amber-600 dark:text-amber-400">
                {t("attention")}
              </span>
            ) : null}
            <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
              {project}
            </span>
          </CommandItem>
        ))}
      </CommandList>
    </CommandDialog>
  )
}
