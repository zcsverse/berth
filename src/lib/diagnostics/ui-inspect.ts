import {
  controlName,
  controlRole,
  CONTROLS,
  elementHint,
} from "@/lib/diagnostics/controls"
import {
  readTimeline,
  recordAction,
  recordError,
} from "@/lib/diagnostics/timeline"
import { isLocalDesktop } from "@/lib/transport/detect"
import { useSidebarViewStore } from "@/components/layout/sidebar/views"
import { readWorkspaceLayoutProjection } from "@/hooks/workspace/use-workspace-layout"
import { workspaceTabRefEqual } from "@/lib/workspace/workspace-pane-model"
import {
  workspaceTabKey,
  type WorkspaceTabRef,
} from "@/lib/workspace/workspace-tab-placement"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useTabStore } from "@/stores/tab-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

/** 浮层菜单项松手时由组件补发一次 click，和刚记下的按下是同一次操作。 */
const SAME_ACTION_MS = 1_000

/** 标签的种类：文件给文件名，会话与终端的标题是用户内容，只给种类。 */
function describeTab(ref: WorkspaceTabRef | null): string {
  if (!ref) return "no tab"
  if (ref.kind === "global") return ref.id
  if (ref.kind === "primary") {
    const { rawTabs } = useTabStore.getState()
    return rawTabs.find((item) => item.id === ref.id)?.kind ?? "session"
  }
  const { fileTabs } = useWorkspaceFileStore.getState()
  const tab = fileTabs.find((item) => item.id === ref.id)
  return tab?.kind === "file" ? `file ${tab.title}` : (tab?.kind ?? "file")
}

/** 焦点所在的标签。 */
const currentView = () =>
  describeTab(useWorkspaceLayoutStore.getState().activeWorkspaceTab)

/** 侧栏停在哪个视图；收起时为 null。 */
const currentSidebar = () =>
  useAppUiStore.getState().sidebarOpen
    ? useSidebarViewStore.getState().view
    : null

/** 同时看得见的各栏：只报焦点那个，会让人以为别的没开着。 */
function currentPanes() {
  const { activeTabByPane, activeWorkspaceTab, splitActive } =
    readWorkspaceLayoutProjection()
  const { projectHomeOver, auxPanelOpen } = useAppUiStore.getState()
  const files = activeTabByPane.files
  const home = !files || projectHomeOver === workspaceTabKey(files)
  const pane = (name: string, ref: WorkspaceTabRef | null) => ({
    pane: name,
    shows: describeTab(ref),
    focused: !!ref && workspaceTabRefEqual(ref, activeWorkspaceTab),
  })
  return [
    home
      ? { pane: "main", shows: "space home", focused: false }
      : pane("main", files),
    ...(splitActive ? [pane("split", activeTabByPane["files-split"])] : []),
    ...(auxPanelOpen
      ? [pane("right panel", activeTabByPane.conversation)]
      : []),
  ]
}

/** 开始记录这个页面上的操作与报错；返回停止函数。 */
export function watchUi(): () => void {
  let last = { text: "", at: -Infinity }
  const record = (event: Event, button: number) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const el = target.closest(CONTROLS)
    // 点在不是控件的地方也记：「点了没反应」常常就是这个。
    let text = el ? controlRole(el) : elementHint(target)
    const name = el && controlName(el)
    if (name) text += ` "${name}"`
    if (el?.matches(":disabled,[aria-disabled=true]")) text += " (disabled)"
    if (button === 2) text += " (right button)"
    const now = performance.now()
    if (
      event.type === "click" &&
      last.text === text &&
      now - last.at < SAME_ACTION_MS
    )
      return
    last = { text, at: now }
    recordAction("click", text)
  }
  const onPointer = (event: PointerEvent) => record(event, event.button)
  // 键盘触发的没有 pointerdown，detail 为 0。
  const onClick = (event: MouseEvent) => {
    if (event.detail === 0) record(event, 0)
  }
  const onError = (event: ErrorEvent) =>
    recordError(event.error ?? event.message)
  const onRejection = (event: PromiseRejectionEvent) =>
    recordError(event.reason)

  const follow = (read: () => string) => {
    let shown = read()
    recordAction("view", shown)
    return () => {
      const next = read()
      if (next === shown) return
      shown = next
      recordAction("view", next)
    }
  }
  const onSidebar = follow(() => `sidebar ${currentSidebar() ?? "closed"}`)
  const stops = [
    useWorkspaceLayoutStore.subscribe(follow(currentView)),
    useSidebarViewStore.subscribe(onSidebar),
    useAppUiStore.subscribe(onSidebar),
  ]
  window.addEventListener("pointerdown", onPointer, true)
  window.addEventListener("click", onClick, true)
  window.addEventListener("error", onError)
  window.addEventListener("unhandledrejection", onRejection)
  return () => {
    stops.forEach((stop) => stop())
    window.removeEventListener("pointerdown", onPointer, true)
    window.removeEventListener("click", onClick, true)
    window.removeEventListener("error", onError)
    window.removeEventListener("unhandledrejection", onRejection)
  }
}

/** `berth doctor` 来问时交回的内容。 */
export function inspectUi() {
  return {
    /** 是不是本机的桌面窗口；远程页面没有对应的截图。 */
    desktop: isLocalDesktop(),
    now: Date.now(),
    utcOffsetMinutes: -new Date().getTimezoneOffset(),
    viewport: [innerWidth, innerHeight],
    visible: document.visibilityState === "visible",
    view: currentView(),
    panes: currentPanes(),
    sidebar: currentSidebar(),
    timeline: readTimeline(),
  }
}
