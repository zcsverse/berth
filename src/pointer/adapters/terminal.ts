import { isTerminalTab } from "@/lib/workspace/primary-tabs"
import { useTabStore } from "@/stores/tab-store"
import { useTerminalRuntimeStore } from "@/stores/terminal-runtime-store"

import type { PointerSelection, SourceIdentity, SourceRef } from "../types"

type TerminalIdentity = Extract<SourceIdentity, { type: "terminal" }>

export type TerminalSelectionApi = {
  getSelection: () => string
  onSelectionChange: (listener: () => void) => { dispose: () => void }
}

export type TerminalPointerApi = {
  reportSelection: (selection: PointerSelection | null) => void
}

/** 与 terminald `folder_session_name` / `terminal_session_name` 对齐。 */
export function terminalPaneSession(input: {
  folderId: number | null | undefined
  terminalId: string
}): string {
  if (input.folderId != null) return String(input.folderId)
  const component = Array.from(input.terminalId, (character) =>
    /[A-Za-z0-9_-]/.test(character) ? character : "_"
  ).join("")
  return `berth-terminal-${component}`
}

export function readTerminalSourceIdentity(
  terminalId: string
): TerminalIdentity | null {
  const session = useTerminalRuntimeStore.getState().sessions[terminalId]
  const tab = useTabStore
    .getState()
    .rawTabs.find(
      (candidate) =>
        isTerminalTab(candidate) &&
        candidate.terminalId === terminalId &&
        (!session?.backendInstanceId ||
          candidate.backendInstanceId === session.backendInstanceId)
    )
  const backendInstanceId =
    session?.backendInstanceId ||
    (tab && isTerminalTab(tab) ? tab.backendInstanceId : "")
  if (!backendInstanceId.trim() || !terminalId.trim()) return null
  const folderId = tab && isTerminalTab(tab) ? tab.folderId : null
  const cwd =
    session?.lastKnownCwd ||
    (tab && isTerminalTab(tab)
      ? (tab.lastKnownCwd ?? tab.initialCwd)
      : undefined)
  const title = tab && isTerminalTab(tab) ? tab.title : undefined
  return {
    type: "terminal",
    backendInstanceId,
    terminalId,
    pane: {
      session: terminalPaneSession({ folderId, terminalId }),
      window: terminalId,
      index: 0,
    },
    ...(cwd?.trim() ? { cwd: cwd.trim() } : {}),
    ...(title?.trim() ? { title: title.trim() } : {}),
  }
}

export function selectionFromTerminal(input: {
  excerpt: string
  identity: TerminalIdentity | null
}): PointerSelection | null {
  const excerpt = input.excerpt.replace(/\r\n?/g, "\n")
  if (!excerpt.trim()) return null
  const source: SourceRef | null = input.identity
    ? { identity: input.identity, excerpt }
    : null
  return { excerpt, editable: false, source }
}

/**
 * 把 xterm 选区报到 pointer，并按终端鼠标追踪状态分层管理右键所有权。
 * 右键菜单仍由 PointerProvider 统一弹出。
 */
export function bindTerminalPointer(options: {
  host: HTMLElement
  term: TerminalSelectionApi
  getIdentity: () => TerminalIdentity | null
  getPointer: () => TerminalPointerApi | null
  /** 终端当前是否处于鼠标追踪模式（如全屏 Agent TUI / vim / htop）。 */
  isMouseTracking?: () => boolean
}): () => void {
  const { host, term, getIdentity, getPointer, isMouseTracking } = options
  host.setAttribute("data-pointer-surface", "")
  host.setAttribute("data-pointer-mode", "terminal")

  let hasReportedSelection = false

  const syncMouseTrackingAttr = () => {
    const tracking = Boolean(isMouseTracking?.())
    if (tracking) {
      host.setAttribute("data-terminal-mouse-tracking", "true")
    } else {
      host.removeAttribute("data-terminal-mouse-tracking")
    }
    return tracking
  }

  const readSelection = () =>
    selectionFromTerminal({
      excerpt: term.getSelection(),
      identity: getIdentity(),
    })

  const report = () => {
    const pointer = getPointer()
    if (!pointer) return
    const selection = readSelection()
    hasReportedSelection = Boolean(selection)
    pointer.reportSelection(selection)
  }

  const onSelectionChange = () => {
    const tracking = syncMouseTrackingAttr()
    const pointer = getPointer()
    if (!pointer) return
    const selection = readSelection()
    // 鼠标追踪模式下若未产生真实宿主选区，不触发额外上报打扰 PointerProvider。
    if (tracking && !selection && !hasReportedSelection) return
    hasReportedSelection = Boolean(selection)
    pointer.reportSelection(selection)
  }

  const onPointerDown = (event: PointerEvent) => {
    const tracking = syncMouseTrackingAttr()
    if (event.button !== 2) return
    if (tracking && !event.shiftKey) return
    report()
    if (tracking && event.shiftKey) {
      // Shift + 右键强制归宿主：阻止事件继续下传给 xterm 被 TUI 吞掉。
      event.stopPropagation()
    }
  }

  const onMouseDown = (event: MouseEvent) => {
    const tracking = syncMouseTrackingAttr()
    if (event.button !== 2) return
    if (tracking && event.shiftKey) {
      report()
      event.stopPropagation()
    }
  }

  const onMouseUp = (event: MouseEvent) => {
    const tracking = syncMouseTrackingAttr()
    if (event.button === 2 && tracking && event.shiftKey) {
      event.stopPropagation()
    }
  }

  const onContextMenu = (event: MouseEvent) => {
    const tracking = syncMouseTrackingAttr()
    if (tracking && event.shiftKey) {
      report()
    }
  }

  const change = term.onSelectionChange(onSelectionChange)
  host.addEventListener("pointerdown", onPointerDown, true)
  host.addEventListener("mousedown", onMouseDown, true)
  host.addEventListener("mouseup", onMouseUp, true)
  host.addEventListener("contextmenu", onContextMenu, true)
  if (!syncMouseTrackingAttr() || term.getSelection().trim()) {
    report()
  }

  return () => {
    change.dispose()
    host.removeEventListener("pointerdown", onPointerDown, true)
    host.removeEventListener("mousedown", onMouseDown, true)
    host.removeEventListener("mouseup", onMouseUp, true)
    host.removeEventListener("contextmenu", onContextMenu, true)
    host.removeAttribute("data-terminal-mouse-tracking")
    hasReportedSelection = false
    getPointer()?.reportSelection(null)
  }
}
