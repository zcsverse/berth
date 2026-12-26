"use client"

import { useTranslations } from "next-intl"
import { FileDiff, Folder, GitBranch } from "lucide-react"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import {
  useProjectPanelStore,
  useSidebarViewStore,
} from "@/components/layout/sidebar/views"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useIsActiveChatMode } from "@/hooks/use-is-active-chat-mode"
import { useWorkspaceStateStore } from "@/hooks/workspace/use-workspace-state-store"
import { projectName } from "@/lib/workspace/projects"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

const SEGMENT =
  "flex h-[22px] min-w-0 items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-foreground/5 hover:text-foreground"

/**
 * 状态栏的项目段，同时是侧栏下方当前项目面板的标题与开关：显示当前分支（没有分支时显示项目名），点击收起或展开面板。
 * 不在项目视图或侧栏已收起时，点击先回到项目视图再展开，面板收起后这里是唯一的展开入口。
 */
export function StatusBarProject() {
  const t = useTranslations("ProjectPanel")
  const { activeFolder } = useActiveFolder()
  const branch = useAppWorkspaceStore((s) =>
    activeFolder
      ? (s.branches.get(activeFolder.id) ?? activeFolder.git_branch ?? null)
      : null
  )
  const sidebarOpen = useAppUiStore((s) => s.sidebarOpen)
  const toggleSidebar = useAppUiStore((s) => s.toggleSidebar)
  const view = useSidebarViewStore((s) => s.view)
  const setView = useSidebarViewStore((s) => s.setView)
  const { collapsed, maximized, setCollapsed, setMaximized, showPanel } =
    useProjectPanelStore()
  const { isActive: settingsActive, closeSettings } = useSettingsWorkspace()

  const name = activeFolder ? projectName(activeFolder) : t("noProject")
  const shown = sidebarOpen && view === "projects" && (!collapsed || maximized)
  const action = shown ? t("collapse") : t("expand")

  // 面板开着时它已订阅这个目录的状态流，这里只共用；面板没开就没有现成的数，不为一个数字另开监视。
  const isChatMode = useIsActiveChatMode()
  const { git } = useWorkspaceStateStore(
    shown && !isChatMode ? (activeFolder?.path ?? null) : null
  )
  const uncommitted = t("uncommitted", { count: git.length })

  const toggle = () => {
    if (shown) {
      setMaximized(false)
      setCollapsed(true)
      return
    }
    if (!sidebarOpen) toggleSidebar()
    setView("projects")
    setCollapsed(false)
    // 设置是模式：切到别的视图就退出设置。
    if (settingsActive) closeSettings()
  }

  return (
    <>
      <button
        type="button"
        className={SEGMENT}
        title={
          activeFolder ? `${name} · ${activeFolder.path} · ${action}` : action
        }
        aria-expanded={shown}
        onClick={toggle}
      >
        {branch ? (
          <GitBranch aria-hidden className="size-3.5 shrink-0 text-success" />
        ) : (
          <Folder aria-hidden className="size-3.5 shrink-0" />
        )}
        <span className="max-w-60 truncate">{branch ?? name}</span>
      </button>
      {git.length > 0 ? (
        <button
          type="button"
          className={cn(SEGMENT, "shrink-0 max-md:hidden")}
          title={uncommitted}
          aria-label={uncommitted}
          onClick={() => showPanel("changes")}
        >
          <FileDiff aria-hidden className="size-3.5 shrink-0 text-warning" />
          <span className="tabular-nums">{git.length}</span>
        </button>
      ) : null}
    </>
  )
}
