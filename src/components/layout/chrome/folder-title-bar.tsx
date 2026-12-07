"use client"

import { Menu, PanelRight } from "lucide-react"
import { useTranslations } from "next-intl"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useIsActiveChatMode } from "@/hooks/use-is-active-chat-mode"
import { usePlatform } from "@/hooks/use-platform"
import { Button } from "@/components/ui/button"
import { useAppUiStore } from "@/stores/app-ui-store"
import {
  MAC_TRAFFIC_LIGHT_INSET,
  hasNativeWindowChrome,
} from "@/lib/window-chrome"
import { cn } from "@/lib/utils"
import { WindowControls } from "@/components/layout/chrome/window-controls"
import { TerminalCommandsMenu } from "@/components/layout/aux-panel/terminal-commands"
import { useIsMobile } from "@/hooks/use-mobile"

/**
 * 手机浏览器（远程）没有窗口可拖、也没有窗口按钮：不挂标题栏，侧栏 / 辅助面板开关并进 tab 栏，
 * 省下一整行。Tauri 窄窗口同样走手机布局，但标题栏承担拖动与窗口按钮，仍保留。
 */
export function useInlineMobileChrome(): boolean {
  const isMobile = useIsMobile()
  // 远程页注入了 Tauri shim，isDesktop() 也为真；要看的是有没有原生窗口
  return isMobile && !hasNativeWindowChrome()
}

/** 开关放进 tab 栏时：桌面与小按钮同尺寸，手机端放大触控热区避免误触。 */
export const TAB_BAR_TOGGLE =
  "h-6 w-6 rounded-md [&_svg]:size-3.5 max-md:h-9 max-md:w-9 max-md:[&_svg]:size-4"

export function SidebarToggleButton({ className }: { className?: string }) {
  const tTitleBar = useTranslations("Folder.folderTitleBar")
  const sidebarOpen = useAppUiStore((state) => state.sidebarOpen)
  const toggle = useAppUiStore((state) => state.toggleSidebar)
  const label = tTitleBar(sidebarOpen ? "hideSidebar" : "showSidebar")
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn("h-8 w-8 shrink-0", className)}
      onClick={toggle}
      title={label}
      aria-label={label}
    >
      <Menu className="h-4 w-4" />
    </Button>
  )
}

/** 辅助面板开关；面板打开时左侧带出指令菜单。 */
export function AuxPanelToggleButton({ className }: { className?: string }) {
  const tTitleBar = useTranslations("Folder.folderTitleBar")
  const auxPanelOpen = useAppUiStore((state) => state.auxPanelOpen)
  const toggleAuxPanel = useAppUiStore((state) => state.toggleAuxPanel)
  const { activeFolder } = useActiveFolder()
  const isChatMode = useIsActiveChatMode()
  return (
    <>
      {auxPanelOpen && (
        <TerminalCommandsMenu className={cn("h-8 w-8 shrink-0", className)} />
      )}
      <Button
        variant="ghost"
        size="icon"
        className={cn(
          "h-8 w-8 shrink-0",
          auxPanelOpen && "bg-accent",
          className
        )}
        onClick={toggleAuxPanel}
        disabled={!activeFolder && !isChatMode}
        title={tTitleBar("toggleAuxPanel")}
        aria-label={tTitleBar("toggleAuxPanel")}
        aria-pressed={auxPanelOpen}
      >
        <PanelRight className="h-4 w-4" />
      </Button>
    </>
  )
}

/**
 * Mobile-only workspace title bar (`h-10`, matching the desktop column strip).
 *
 * On desktop the full-width title bar was removed: its buttons were relocated
 * into the `ActivityBar` and the fixed `RightEdgeChrome` overlay and its
 * global shortcut control moved to `WorkspaceCommandController`. This bar is
 * mounted only on the mobile path (`FolderLayoutShell`), where the sidebar / aux
 * are `Sheet` overlays that need a compact bar to summon them.
 *
 * It mirrors the desktop chrome directly (rather than via `AppTitleBar`): the
 * left holds the sidebar toggle (settings sit at the bottom of the sidebar icon column).
 * The right holds shortcut commands and the aux toggle. The empty middle is a
 * full-height `data-tauri-drag-region` filler so the window drags by it — plus a macOS
 * traffic-light inset and the Windows/Linux caption buttons (`WindowControls`
 * self-nulls elsewhere), exactly like the desktop edges.
 */
export function FolderTitleBar() {
  const { isMac } = usePlatform()
  const showMacInset = isMac && hasNativeWindowChrome()

  return (
    <div className="flex h-10 shrink-0 items-stretch border-b border-border ws-chrome-border bg-muted/70 select-none">
      {/* macOS traffic-light inset — a window-drag region so the left cluster
        clears the OS-drawn lights. */}
      {showMacInset && (
        <div
          data-tauri-drag-region
          className="h-full shrink-0"
          style={{ width: MAC_TRAFFIC_LIGHT_INSET }}
        />
      )}
      {/* 设置在侧栏图标列底部（与桌面活动栏一致），这里只留侧栏开关。 */}
      <div className="flex shrink-0 items-center gap-1 pl-2">
        <SidebarToggleButton />
      </div>
      {/* Empty middle is a full-height window-drag region. */}
      <div data-tauri-drag-region className="h-full min-w-0 flex-1" />
      {/* Right cluster: aux panel toggle. Terminal creation is a
        primary-resource action in the resource menu above, never a legacy
        panel toggle. */}
      <div className="flex shrink-0 items-center gap-1 pr-2">
        <AuxPanelToggleButton />
      </div>
      {/* Windows/Linux caption buttons; self-nulls on macOS / web. */}
      <WindowControls />
    </div>
  )
}
