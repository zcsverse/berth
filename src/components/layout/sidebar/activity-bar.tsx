"use client"

import { memo, useEffect, type ReactNode } from "react"
import { PanelLeft, Puzzle, Settings } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import { usePlatform } from "@/hooks/use-platform"
import { hasNativeWindowChrome } from "@/lib/window-chrome"
import { cn } from "@/lib/utils"
import { SETTINGS_GLOBAL_TAB_ID } from "@/lib/workspace/settings-tab"
import { workspaceTabRefEqual } from "@/lib/workspace/workspace-pane-model"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { commandHint } from "@/components/layout/commands/commands"
import {
  pluginSidebarViewId,
  usePluginViewsStore,
} from "@/lib/plugins/plugin-views"
import { listenForEditorRenders } from "@/lib/plugins/plugin-embed"
import {
  restoreViewBeforeSettings,
  showSettingsView,
  SIDEBAR_VIEWS,
  useSidebarViewLabel,
  useSidebarViewStore,
  type SidebarView,
} from "@/components/layout/sidebar/views"

const ICON_BUTTON =
  "relative size-9 shrink-0 rounded-lg text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
const ACTIVE_ICON_BUTTON =
  "bg-accent text-accent-foreground hover:bg-accent before:absolute before:-left-1.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full before:bg-primary"

/**
 * One icon per sidebar view. On desktop, clicking the active view while the
 * sidebar is open collapses it, and any view icon reopens a collapsed sidebar.
 */
export function SidebarViewNav({ className }: { className?: string }) {
  const t = useTranslations("Folder.sidebar")
  const view = useSidebarViewStore((state) => state.view)
  const setView = useSidebarViewStore((state) => state.setView)
  const sidebarOpen = useAppUiStore((state) => state.sidebarOpen)
  const toggleSidebar = useAppUiStore((state) => state.toggleSidebar)
  const getLabel = useSidebarViewLabel()
  const { isActive: settingsActive, leaveSettings } = useSettingsWorkspace()
  const loadPluginViews = usePluginViewsStore((state) => state.load)
  const pluginViews = usePluginViewsStore((state) => state.views)
  // 离开设置时重读：可能刚在「工具」里启停了插件。
  useEffect(() => {
    if (!settingsActive) void loadPluginViews()
  }, [settingsActive, loadPluginViews])
  // 插件编辑器的渲染请求（`berth.editor.render`）跟插件视图一起在主窗口就绪
  useEffect(listenForEditorRenders, [])

  const items: {
    id: SidebarView
    icon: ReactNode
  }[] = [
    ...SIDEBAR_VIEWS.map((item) => ({
      id: item.id,
      icon: <item.icon className="size-[1.125rem]" />,
    })),
    ...pluginViews
      .filter((view) => view.location === "sidebar")
      .map((view) => ({
        id: pluginSidebarViewId(view),
        icon: <PluginViewIcon src={view.icon} />,
      })),
  ]

  return (
    <nav
      aria-label={t("views")}
      className={cn("flex flex-col items-center gap-1.5", className)}
    >
      {items.map((item) => {
        const active = sidebarOpen && view === item.id
        const label = getLabel(item.id)
        return (
          <Button
            key={item.id}
            variant="ghost"
            size="icon"
            className={cn(ICON_BUTTON, active && ACTIVE_ICON_BUTTON)}
            onClick={() => {
              if (!sidebarOpen || view === item.id) toggleSidebar()
              setView(item.id)
              // 切到别的视图就离开设置（tab 留着，可点回）。
              if (settingsActive) leaveSettings()
            }}
            title={label}
            aria-label={label}
            aria-pressed={active}
          >
            {item.icon}
          </Button>
        )
      })}
    </nav>
  )
}

/** 插件视图图标：用作遮罩、填当前文字色，与内置图标一样随主题与激活态变色。 */
function PluginViewIcon({ src }: { src?: string | null }) {
  if (!src) return <Puzzle className="size-[1.125rem]" />
  return (
    <span
      aria-hidden="true"
      className="size-[1.125rem] bg-current"
      style={{
        maskImage: `url("${src}")`,
        maskSize: "contain",
        maskRepeat: "no-repeat",
        maskPosition: "center",
      }}
    />
  )
}

/**
 * 设置激活时侧栏切到设置视图，离开时回到之前的视图。
 *
 * 设置在中间栏、焦点在终端时两边同时看得见：这时换侧栏视图照用户的来，焦点回到设置再切回。
 */
export function useSettingsViewSync() {
  const { isActive } = useSettingsWorkspace()
  const focused =
    useWorkspaceLayoutStore((state) =>
      workspaceTabRefEqual(state.activeWorkspaceTab, {
        kind: "global",
        id: SETTINGS_GLOBAL_TAB_ID,
      })
    ) && isActive
  useEffect(() => {
    if (!isActive) {
      restoreViewBeforeSettings()
      return
    }
    showSettingsView()
    const ui = useAppUiStore.getState()
    if (!ui.sidebarOpen) ui.toggleSidebar()
  }, [isActive])
  useEffect(() => {
    if (!focused) return
    if (!document.documentElement.matches(":active")) {
      showSettingsView()
      return
    }
    // 正按着设置页里的东西：列表这时搬进侧栏，这一下就点空了，等它点完。
    let timer = 0
    const onUp = () => {
      timer = window.setTimeout(showSettingsView)
    }
    window.addEventListener("pointerup", onUp, { once: true, capture: true })
    return () => {
      window.removeEventListener("pointerup", onUp, true)
      window.clearTimeout(timer)
    }
  }, [focused])
}

/** 底部入口：设置，常驻在视图图标下方（桌面在活动栏底部，手机在侧栏图标列底部）。设备监控已合并到项目列表视图。 */
export function FooterNav() {
  const tTitleBar = useTranslations("Folder.folderTitleBar")
  const { isActive: settingsActive, openSettings } = useSettingsWorkspace()
  const settingsLabel = tTitleBar("openSettings")
  return (
    <nav className="flex flex-col items-center gap-1.5">
      <Button
        variant="ghost"
        size="icon"
        className={cn(ICON_BUTTON, settingsActive && ACTIVE_ICON_BUTTON)}
        onClick={() => {
          openSettings()
          const ui = useAppUiStore.getState()
          if (!ui.sidebarOpen) ui.toggleSidebar()
        }}
        title={tTitleBar("withShortcut", {
          label: settingsLabel,
          shortcut: commandHint("open_settings"),
        })}
        aria-label={settingsLabel}
        aria-pressed={settingsActive}
      >
        <Settings className="size-[1.125rem]" />
      </Button>
    </nav>
  )
}

/**
 * Desktop activity bar: a fixed column left of the sidebar that stays visible
 * when the sidebar collapses. Top: sidebar toggle and views; bottom: the settings
 * gear. Device monitor and adding a project live in the project list header.
 */
export const ActivityBar = memo(function ActivityBar() {
  useSettingsViewSync()
  const tTitleBar = useTranslations("Folder.folderTitleBar")
  const sidebarOpen = useAppUiStore((state) => state.sidebarOpen)
  const toggleSidebar = useAppUiStore((state) => state.toggleSidebar)
  const { isMac } = usePlatform()
  // The macOS traffic lights sit over the top cell, so the toggle moves down.
  const macTrafficLights = isMac && hasNativeWindowChrome()

  const toggleLabel = tTitleBar(sidebarOpen ? "hideSidebar" : "showSidebar")
  const toggleButton = (
    <Button
      variant="ghost"
      size="icon"
      className={ICON_BUTTON}
      onClick={toggleSidebar}
      title={tTitleBar("withShortcut", {
        label: toggleLabel,
        shortcut: commandHint("toggle_sidebar"),
      })}
      aria-label={toggleLabel}
    >
      <PanelLeft className="size-[1.125rem]" />
    </Button>
  )

  return (
    <div
      data-activity-bar
      className="flex h-full w-12 shrink-0 flex-col items-center border-r border-border/50 ws-chrome-border ws-surface-sidebar select-none"
    >
      <div
        data-berth-drag-region
        className="flex h-10 w-full shrink-0 items-center justify-center border-b border-border/50 ws-chrome-border"
      >
        {macTrafficLights ? null : toggleButton}
      </div>
      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto no-scrollbar py-2">
        {macTrafficLights ? toggleButton : null}
        <SidebarViewNav />
      </div>
      <div className="flex w-full shrink-0 flex-col items-center gap-1.5 pb-2">
        <FooterNav />
      </div>
    </div>
  )
})
