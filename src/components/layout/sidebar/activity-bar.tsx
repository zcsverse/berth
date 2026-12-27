"use client"

import { Fragment, memo, useEffect, type ReactNode } from "react"
import { Puzzle, Settings } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { usePlatform } from "@/hooks/use-platform"
import { hasNativeWindowChrome } from "@/lib/window-chrome"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import { cn } from "@/lib/utils"
import { SETTINGS_GLOBAL_TAB_ID } from "@/lib/workspace/settings-tab"
import { workspaceTabRefEqual } from "@/lib/workspace/workspace-pane-model"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { commandHint } from "@/components/layout/commands/commands"
import {
  pluginSidebarViewId,
  usePluginViewsStore,
} from "@/lib/plugins/plugin-views"
import { onDataChanged, PLUGINS_TOPIC } from "@/lib/data-watch"
import { listenForEditorRenders } from "@/lib/plugins/plugin-embed"
import { MaskIcon } from "@/components/layout/sidebar/sidebar-header"
import { StatusBarAlerts } from "@/components/layout/status-bar/status-bar-alerts"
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
  "bg-primary/12 text-primary hover:bg-primary/12 hover:text-primary"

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
  useEffect(
    () => onDataChanged(PLUGINS_TOPIC, () => void loadPluginViews()),
    [loadPluginViews]
  )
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
        icon: view.icon ? (
          <MaskIcon src={view.icon} className="size-[1.125rem]" />
        ) : (
          <Puzzle className="size-[1.125rem]" />
        ),
      })),
  ]

  return (
    <nav
      aria-label={t("views")}
      className={cn("flex flex-col items-center gap-1.5", className)}
    >
      {items.map((item, index) => {
        const active = sidebarOpen && view === item.id
        const label = getLabel(item.id)
        const button = (
          <Button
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
        return (
          <Fragment key={item.id}>
            {/* 内置视图与插件视图之间 */}
            {index === SIDEBAR_VIEWS.length ? (
              <div
                role="separator"
                className="my-0.5 h-px w-5 shrink-0 bg-border"
              />
            ) : null}
            {button}
          </Fragment>
        )
      })}
    </nav>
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
 * 桌面活动栏：侧栏左边常驻的一列，侧栏收起也在。上面是各视图，底部是告警与设置。
 * macOS 窗口按钮压在左上角，顶部让出一格作拖拽区；其他系统左上角没有东西，图标从顶上排起。
 */
export const ActivityBar = memo(function ActivityBar() {
  useSettingsViewSync()
  const sidebarOpen = useAppUiStore((state) => state.sidebarOpen)
  const { isMac } = usePlatform()
  const macInset = isMac && hasNativeWindowChrome()

  return (
    <div
      data-activity-bar
      className="flex h-full w-12 shrink-0 flex-col ws-surface-sidebar select-none"
    >
      {macInset ? (
        <div data-berth-drag-region className="h-10 w-full shrink-0" />
      ) : null}
      <div
        className={cn(
          "flex min-h-0 w-full flex-1 flex-col items-center",
          // 侧栏收起后直接挨着内容区，才需要一条线
          !sidebarOpen && "border-r border-border/50 ws-chrome-border"
        )}
      >
        <div
          className={cn(
            "flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto no-scrollbar",
            // 从顶上排起时，第一个图标与侧栏顶栏（h-10）的按钮对齐
            macInset ? "py-1.5" : "py-0.5"
          )}
        >
          <SidebarViewNav />
        </div>
        <div className="flex w-full shrink-0 flex-col items-center gap-1.5 pt-1.5 pb-2">
          <StatusBarAlerts className={ICON_BUTTON} />
          <FooterNav />
        </div>
      </div>
    </div>
  )
})
