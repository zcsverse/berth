"use client"

import { useTranslations } from "next-intl"
import { SettingsListTarget } from "@/components/settings/settings-split"
import { SidebarHeaderTabs } from "@/components/layout/sidebar/sidebar-header"
import {
  GENERAL_SECTIONS,
  SETTINGS_NAV,
  generalSections,
  isGeneralPage,
  settingsNavOf,
  useGeneralSectionStore,
} from "@/components/settings/settings-nav"
import { useOpenWorkbenchPanel } from "@/hooks/workspace/use-open-workbench-panel"
import { useWorkbenchLayout } from "@/hooks/workspace/use-workbench-layout"
import { cn } from "@/lib/utils"
import type { SettingsPageId } from "@/lib/workspace/settings-tab"

function useSettingsPage(): SettingsPageId {
  return (useWorkbenchLayout().selected.settings ??
    "model-providers") as SettingsPageId
}

/** 侧栏标题：当前设置页的名字（页签挂上之前显示）。 */
export function useSettingsTitle(): string {
  const t = useTranslations("Workbench.panels")
  const nav = settingsNavOf(useSettingsPage())
  return t(SETTINGS_NAV.find((item) => item.id === nav)!.labelKey)
}

/**
 * 侧栏「设置」视图的正文：当前页的列表（页面经 `SettingsSplit` 渲染进来）；
 * 「通用」没有自己的列表，这里列出外观与高级的分节。
 */
export function SettingsSidebar({ open }: { open: boolean }) {
  const page = useSettingsPage()
  return (
    <>
      <SettingsPageTabs page={page} />
      {isGeneralPage(page) ? (
        <GeneralSections page={page} />
      ) : // 侧栏收起时不提供落点，列表回到页内，免得藏在看不见的侧栏里。
      open ? (
        <SettingsListTarget />
      ) : null}
    </>
  )
}

/** 侧栏顶部页签：模型供应商 / 工具 / 通用。 */
function SettingsPageTabs({ page }: { page: SettingsPageId }) {
  const t = useTranslations("Workbench.panels")
  const { openSettings } = useOpenWorkbenchPanel()
  return (
    <SidebarHeaderTabs
      tabs={SETTINGS_NAV.map((item) => ({
        id: item.id,
        label: t(item.labelKey),
        icon: item.icon,
      }))}
      value={settingsNavOf(page)}
      onChange={(id) => openSettings(id === "general" ? "appearance" : id)}
    />
  )
}

function GeneralSections({ page }: { page: keyof typeof GENERAL_SECTIONS }) {
  const tPanels = useTranslations("Workbench.panels")
  const t = useTranslations("SettingsShell.sections")
  const { openSettings } = useOpenWorkbenchPanel()
  const selected = useGeneralSectionStore((s) => s.section)
  return (
    <nav className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2">
      {(Object.keys(GENERAL_SECTIONS) as (keyof typeof GENERAL_SECTIONS)[]).map(
        (group) => (
          <div key={group} className="mb-2 flex flex-col gap-0.5">
            <p className="px-2.5 pb-0.5 pt-1 text-[11px] font-medium text-muted-foreground">
              {tPanels(group)}
            </p>
            {generalSections(group).map((section, index) => {
              const active =
                page === group &&
                (selected === section ||
                  (index === 0 &&
                    !(generalSections(group) as readonly string[]).includes(
                      selected ?? ""
                    )))
              return (
                <button
                  key={section}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    useGeneralSectionStore.setState({
                      section,
                      mobileDetailOpen: true,
                    })
                    openSettings(group)
                  }}
                  className={cn(
                    "rounded-md px-2.5 py-1.5 text-left text-sm",
                    active
                      ? "bg-muted font-medium text-foreground"
                      : "text-foreground/80 hover:bg-muted/50 hover:text-foreground"
                  )}
                >
                  {t(section)}
                </button>
              )
            })}
          </div>
        )
      )}
    </nav>
  )
}
