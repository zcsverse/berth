"use client"

import type { ReactNode } from "react"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { useTranslations } from "next-intl"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useIsMobile } from "@/hooks/use-mobile"
import { useOpenWorkbenchPanel } from "@/hooks/workspace/use-open-workbench-panel"
import { useRemoteLiteMode } from "@/lib/transport"
import {
  GENERAL_SECTIONS,
  generalSections,
  useGeneralSection,
  useGeneralSectionStore,
  type GeneralPage,
} from "./settings-nav"

/**
 * 移动端「通用」设置两级外壳：
 * - 一级：单屏列出外观与高级全部分节，点击进入对应子页；
 * - 二级：顶部带返回条，下方只渲染当前分节内容。
 * 桌面端透明直出 children，不影响既有侧栏分节切换。
 */
export function MobileGeneralSettingsShell({
  page,
  children,
}: {
  page: GeneralPage
  children: ReactNode
}) {
  const isMobile = useIsMobile()
  const mobileDetailOpen = useGeneralSectionStore((s) => s.mobileDetailOpen)
  const currentSection = useGeneralSection(page)
  const { openSettings } = useOpenWorkbenchPanel()
  const tPanels = useTranslations("Workbench.panels")
  const tShell = useTranslations("SettingsShell")
  const tSections = useTranslations("SettingsShell.sections")
  // 订阅轻量模式变化，切换后列表即时刷新
  useRemoteLiteMode()

  if (!isMobile) return <>{children}</>

  if (!mobileDetailOpen) {
    return (
      <ScrollArea className="h-full">
        <nav className="flex flex-col gap-3 p-3">
          {(
            Object.keys(GENERAL_SECTIONS) as (keyof typeof GENERAL_SECTIONS)[]
          ).map((group) => (
            <div key={group} className="space-y-1">
              <p className="px-2 text-xs font-medium text-muted-foreground">
                {tPanels(group)}
              </p>
              <div className="divide-y divide-border/50 overflow-hidden rounded-xl border bg-card">
                {generalSections(group).map((section) => (
                  <button
                    key={section}
                    type="button"
                    onClick={() => {
                      useGeneralSectionStore.setState({
                        section,
                        mobileDetailOpen: true,
                      })
                      openSettings(group)
                    }}
                    className="flex min-h-11 w-full items-center justify-between px-3.5 py-2.5 text-left text-sm transition-colors hover:bg-muted/50 active:bg-muted"
                  >
                    <span>{tSections(section)}</span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                  </button>
                ))}
              </div>
            </div>
          ))}
        </nav>
      </ScrollArea>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-2">
        <button
          type="button"
          onClick={() =>
            useGeneralSectionStore.setState({ mobileDetailOpen: false })
          }
          className="inline-flex h-9 items-center gap-1 rounded-md px-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="size-4 shrink-0" />
          <span>{tShell("back")}</span>
        </button>
        <span className="truncate text-sm font-medium">
          {tSections(currentSection as never)}
        </span>
      </div>
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  )
}
