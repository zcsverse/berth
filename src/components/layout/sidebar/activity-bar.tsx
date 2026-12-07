"use client"

import { memo, useEffect, useRef, useState, type ReactNode } from "react"
import { PanelLeft, Puzzle, Settings } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import { listBerthTasks } from "@/lib/agent/berth-tasks"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { mainFolderId } from "@/lib/workspace/projects"
import { usePlatform } from "@/hooks/use-platform"
import { useRemoteLiteMode } from "@/lib/transport"
import { hasNativeWindowChrome } from "@/lib/window-chrome"
import { cn } from "@/lib/utils"
import type { SettingsPageId } from "@/lib/workspace/settings-tab"
import { useWorkbenchLayout } from "@/hooks/workspace/use-workbench-layout"
import { SETTINGS_NAV, settingsNavOf } from "@/components/settings/settings-nav"
import { commandHint } from "@/components/layout/commands/commands"
import {
  pluginSidebarViewId,
  usePluginViewsStore,
} from "@/lib/plugins/plugin-views"
import { listenForEditorRenders } from "@/lib/plugins/plugin-embed"
import {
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
  const { isActive: settingsActive, closeSettings } = useSettingsWorkspace()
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
              // 设置是模式：切到别的视图就退出设置。
              if (settingsActive) closeSettings()
            }}
            title={label}
            aria-label={label}
            aria-pressed={active}
          >
            {item.icon}
            {item.id === "tasks" ? <RunningTasksBadge /> : null}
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

/** 角标刷新间隔：只读任务文件，不跑 git。 */
const RUNNING_TASKS_POLL_MS = 10_000

/** 当前项目进行中的任务数（未归档且状态为 in_progress），为 0 时不渲染。 */
function RunningTasksBadge() {
  const t = useTranslations("BerthTasks.tasks")
  const remoteLite = useRemoteLiteMode()
  const { activeFolder } = useActiveFolder()
  // 任务是项目级的：在任一成员里都读主成员（与侧栏任务视图一致）。
  const folderId = useAppWorkspaceStore((state) =>
    activeFolder
      ? (state.allFolders.find((f) => f.id === mainFolderId(activeFolder))
          ?.id ?? activeFolder.id)
      : null
  )
  // 计数连同读到它的项目一起存：切项目后旧数不显示。
  const [loaded, setLoaded] = useState<{ folderId: number; count: number }>()
  useEffect(() => {
    // 远程轻量模式停用 10 秒后台轮询，打开任务视图时再读取
    if (remoteLite || folderId == null) return
    let cancelled = false
    const load = () => {
      if (document.visibilityState !== "visible") return
      void listBerthTasks(folderId)
        .then((response) => {
          if (cancelled || !response.ok) return
          setLoaded({
            folderId,
            count: response.result.tasks.filter(
              (task) => !task.archived && task.status === "in_progress"
            ).length,
          })
        })
        .catch(() => {})
    }
    load()
    const timer = setInterval(load, RUNNING_TASKS_POLL_MS)
    document.addEventListener("visibilitychange", load)
    return () => {
      cancelled = true
      clearInterval(timer)
      document.removeEventListener("visibilitychange", load)
    }
  }, [folderId, remoteLite])
  if (remoteLite) return null
  const count = loaded?.folderId === folderId ? loaded.count : 0
  if (count === 0) return null
  return (
    <span
      title={t("runningCount", { count })}
      className="pointer-events-none absolute right-0.5 top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-sky-500 px-0.5 text-[0.625rem] font-semibold leading-none text-white"
    >
      {count}
    </span>
  )
}

/**
 * 设置是模式：激活时侧栏切到设置视图（列出当前设置页的条目），离开设置时回到原视图。
 * 桌面由活动栏挂，手机（没有活动栏）由外壳挂。
 */
export function useSettingsViewSync() {
  const { isActive, closeSettings } = useSettingsWorkspace()
  const previous = useRef<SidebarView>("projects")
  useEffect(() => {
    const { view, setView } = useSidebarViewStore.getState()
    if (isActive) {
      if (view !== "settings") previous.current = view
      setView("settings")
      const ui = useAppUiStore.getState()
      if (!ui.sidebarOpen) ui.toggleSidebar()
    } else if (view === "settings") {
      // 点了中间的 tab：设置不留在后台。
      closeSettings()
      setView(previous.current)
    }
  }, [isActive, closeSettings])
}

/**
 * 设置的页面图标与齿轮，常驻在视图图标下方（桌面在活动栏底部，手机在侧栏图标列底部）；
 * 齿轮打开「通用」（外观 + 高级），不再单列。点当前页（含齿轮）退出设置。
 */
export function SettingsPageNav() {
  const t = useTranslations("Workbench.panels")
  const tShell = useTranslations("SettingsShell")
  const tTitleBar = useTranslations("Folder.folderTitleBar")
  const { selected } = useWorkbenchLayout()
  const { isActive, openSettings, closeSettings } = useSettingsWorkspace()
  const current = settingsNavOf(
    (selected.settings ?? "model-providers") as SettingsPageId
  )
  return (
    <nav
      aria-label={tShell("title")}
      className="flex flex-col items-center gap-1.5"
    >
      {[
        ...SETTINGS_NAV.filter((item) => item.id !== "general"),
        {
          id: "general" as const,
          icon: Settings,
          label: tTitleBar("openSettings"),
          title: tTitleBar("withShortcut", {
            label: tTitleBar("openSettings"),
            shortcut: commandHint("open_settings"),
          }),
        },
      ].map((item) => {
        const Icon = item.icon
        const active = isActive && current === item.id
        const label = "label" in item ? item.label : t(item.labelKey)
        return (
          <Button
            key={item.id}
            variant="ghost"
            size="icon"
            className={cn(ICON_BUTTON, active && ACTIVE_ICON_BUTTON)}
            onClick={() =>
              active
                ? closeSettings()
                : openSettings(item.id === "general" ? "appearance" : item.id)
            }
            title={"title" in item ? item.title : label}
            aria-label={label}
            aria-pressed={active}
          >
            <Icon className="size-[1.125rem]" />
          </Button>
        )
      })}
    </nav>
  )
}

/**
 * Desktop activity bar: a fixed column left of the sidebar that stays visible
 * when the sidebar collapses. Top: sidebar toggle and views; bottom: settings pages, then
 * the gear, which opens General (appearance + advanced). Adding a project lives in the
 * project list header.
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
        data-tauri-drag-region
        className="flex h-10 w-full shrink-0 items-center justify-center border-b border-border/50 ws-chrome-border"
      >
        {macTrafficLights ? null : toggleButton}
      </div>
      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto no-scrollbar py-2">
        {macTrafficLights ? toggleButton : null}
        <SidebarViewNav />
      </div>
      <div className="flex w-full shrink-0 flex-col items-center gap-1.5 pb-2">
        <SettingsPageNav />
      </div>
    </div>
  )
})
