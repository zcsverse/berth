"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import {
  setCurrentDocumentContext,
  setCurrentWorkspaceTerminal,
} from "@/lib/api"
import { extractAppCommandError } from "@/lib/app-error"
import { randomUUID } from "@/lib/utils"
import type { SourceSpan } from "@/pointer"
import { useReportedSelection } from "@/pointer/reported-selection"
import { useDocumentContextStore } from "@/stores/document-context-store"
import { workspaceTabContextDocumentId } from "@/lib/files/workspace-context-registry"
import { isDesktop } from "@/lib/platform"
import { SETTINGS_GLOBAL_TAB_ID } from "@/lib/workspace/settings-tab"
import {
  WORKSPACE_PANES,
  workspaceTabRefEqual,
} from "@/lib/workspace/workspace-pane-model"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import { useIsMobile } from "@/hooks/use-mobile"
import { useConversationPaneShown } from "@/hooks/workspace/use-conversation-pane-shown"
import { useWorkspaceLayoutProjection } from "@/hooks/workspace/use-workspace-layout"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useTabStore } from "@/stores/tab-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"

/** 查看器定位转成宿主的 location：`N:M` 行号、`page:N` 页码，其余带单位前缀。 */
function spanLocation(span: SourceSpan | undefined): string | undefined {
  if (!span) return undefined
  switch (span.unit) {
    case "lines":
      return `${span.start}:${span.end}`
    case "page":
      return `page:${span.page}`
    case "office":
      return `office:${span.paths.join(",")}`.slice(0, 512)
    case "element":
      return `element:${span.selector}`.slice(0, 512)
  }
}

// 跨工作区挂载串行化 IPC，避免旧实例的迟到清空覆盖新实例的选择。
let fileQueue: Promise<unknown> = Promise.resolve()
let terminalQueue: Promise<unknown> = Promise.resolve()
// 本机窗口和远程页面各自一个实例；宿主据此不让后台页面改写前台页面的状态。
const CLIENT_ID = randomUUID()
const client = (hidden: boolean) => ({
  clientId: CLIENT_ID,
  clientHidden: hidden,
  // 焦点决定谁拥有工作区状态；Linux 上被遮挡的窗口仍报告 visible。
  clientFocused: document.hasFocus(),
})

/** 文件跟随实际单文件宿主，终端只认 GUI 明确选中项，不猜 daemon active pane。 */
export function WorkspaceCurrentSelection() {
  const projection = useWorkspaceLayoutProjection()
  const isMobile = useIsMobile()
  const conversationShown = useConversationPaneShown()
  const auxPanelOpen = useAppUiStore((state) => state.auxPanelOpen)
  const { isActive: settingsActive } = useSettingsWorkspace()
  const primaryTabs = useTabStore((state) => state.tabs)
  const activeFileTabId = useWorkspaceFileStore(
    (state) => state.activeFileTabId
  )
  const [visible, setVisible] = useState(
    () =>
      typeof document === "undefined" || document.visibilityState !== "hidden"
  )
  const [visibilityEpoch, setVisibilityEpoch] = useState(0)

  useEffect(() => {
    const updateVisibility = () => {
      setVisible(document.visibilityState !== "hidden")
      setVisibilityEpoch((epoch) => epoch + 1)
    }
    const hide = () => setVisible(false)
    document.addEventListener("visibilitychange", updateVisibility)
    window.addEventListener("pagehide", hide)
    window.addEventListener("pageshow", updateVisibility)
    // OS 失焦不清空；重新聚焦时可恢复托盘隐藏造成的本机清空。
    window.addEventListener("focus", updateVisibility)
    return () => {
      document.removeEventListener("visibilitychange", updateVisibility)
      window.removeEventListener("pagehide", hide)
      window.removeEventListener("pageshow", updateVisibility)
      window.removeEventListener("focus", updateVisibility)
    }
  }, [])

  // 终端组看得见看辅助面板；主区在对话模式下不挂文件宿主，手机上还会被辅助面板整个盖住。
  const visiblePanes = visible
    ? WORKSPACE_PANES.filter((pane) =>
        pane === "conversation"
          ? conversationShown
          : projection.mode === "fusion" && !(isMobile && auxPanelOpen)
      )
    : []
  const selected = projection.activeWorkspaceTab
  const pane = projection.activePane
  const isCurrent =
    selected !== null &&
    visiblePanes.includes(pane) &&
    projection.paneForTab(selected) === pane &&
    workspaceTabRefEqual(selected, projection.activeTabByPane[pane]) &&
    projection.tabsByPane[pane].some((tab) =>
      workspaceTabRefEqual(tab, selected)
    )
  const isSettingsActive =
    settingsActive &&
    projection.globalTabs.some((tab) => tab.id === SETTINGS_GLOBAL_TAB_ID) &&
    projection.activeTabByPane.files?.kind === "global" &&
    projection.activeTabByPane.files.id === SETTINGS_GLOBAL_TAB_ID
  // 桌面每个 tab 组各有一个文件宿主，只显示该组的激活 tab；移动端仍是单宿主。
  const fileTab = !visible
    ? null
    : isMobile
      ? visiblePanes.includes("files") && projection.activePane === "files"
        ? (projection.fileTabsByPane.files.find(
            (tab) => tab.id === activeFileTabId
          ) ??
          projection.fileTabsByPane.conversation.find(
            (tab) => tab.id === activeFileTabId
          ) ??
          null)
        : null
      : (WORKSPACE_PANES.flatMap((filePane) => {
          const ref = projection.activeTabByPane[filePane]
          if (!visiblePanes.includes(filePane)) return []
          if (ref?.kind !== "file" || ref.id !== activeFileTabId) return []
          if (filePane === "files" && isSettingsActive) return []
          return projection.fileTabsByPane[filePane].filter(
            (tab) => tab.id === ref.id
          )
        })[0] ?? null)
  const terminal =
    isCurrent && selected?.kind === "primary"
      ? primaryTabs.find((tab) => tab.id === selected.id)
      : null
  const terminalId = terminal?.kind === "terminal" ? terminal.terminalId : null
  // 「用户正在看什么」只认查看器经 registerDocument 登记的文档，且必须与可见宿主里的当前 tab 身份一致。
  const registered = useDocumentContextStore(
    (state) => state.current?.document ?? null
  )
  const expectedDocId = fileTab ? workspaceTabContextDocumentId(fileTab) : null
  const registeredMatchesTab =
    registered !== null &&
    expectedDocId !== null &&
    (registered.id
      ? registered.id === expectedDocId
      : fileTab !== null &&
        fileTab.path !== null &&
        registered.path === fileTab.path)
  const document_ =
    fileTab && !fileTab.loading && registeredMatchesTab ? registered : null
  const docId = document_
    ? [
        document_.id ?? "",
        document_.kind,
        document_.path ?? "",
        document_.url ?? "",
      ].join("|")
    : null
  const path = document_?.path ?? null
  const url = document_?.url ?? null
  const title = document_?.title ?? ""
  const mime = document_?.mime ?? null
  const content = document_?.content ?? null
  const pointed = useReportedSelection((state) => state.lastSource)
  const selection = useMemo(() => {
    if (!pointed) return null
    if (
      path &&
      pointed.identity.type === "file" &&
      pointed.identity.path === path
    ) {
      return { text: pointed.excerpt, location: spanLocation(pointed.span) }
    }
    if (
      url &&
      pointed.identity.type === "url" &&
      pointed.identity.url === url
    ) {
      return { text: pointed.excerpt, location: spanLocation(pointed.span) }
    }
    return null
  }, [path, pointed, url])
  const lastFile = useRef<{
    id: string
    path: string | null
    url: string | null
    content: string | null
    kind: string
    title: string
    mime: string | null
    revision: string
    selection: typeof selection
  } | null>(null)
  const committedRevision = useRef<string | null>(null)
  const lastFileEpoch = useRef(-1)
  const fileTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fileSequence = useRef(0)

  useEffect(() => {
    if (!isDesktop()) return
    const previous = lastFile.current
    const epochChanged = lastFileEpoch.current !== visibilityEpoch
    const sameBuffer =
      previous !== null &&
      previous.id === docId &&
      previous.path === path &&
      previous.url === url &&
      previous.title === title &&
      previous.mime === mime &&
      previous.content === content &&
      !epochChanged
    const flushPending = terminalId !== null && fileTimer.current !== null
    const hidden = !visible
    const sameSelection =
      previous?.selection?.text === selection?.text &&
      previous?.selection?.location === selection?.location
    if (sameBuffer && sameSelection && !flushPending) return
    if (!previous && !docId && !epochChanged) return
    const next =
      docId !== null && document_ !== null
        ? {
            id: docId,
            path,
            url,
            content,
            kind: document_.kind,
            title,
            mime,
            selection,
            revision: sameBuffer ? previous.revision : randomUUID(),
          }
        : null
    lastFile.current = next
    lastFileEpoch.current = visibilityEpoch
    const sequence = ++fileSequence.current
    if (fileTimer.current !== null) clearTimeout(fileTimer.current)
    const submit = () => {
      fileTimer.current = null
      fileQueue = fileQueue
        .catch(() => {})
        .then(async () => {
          if (sequence !== fileSequence.current) return
          // 仅已确认提交的版本可发选区增量；正文仍在防抖或排队时一并补齐。
          const delta =
            next !== null && committedRevision.current === next.revision
          committedRevision.current = null
          if (!next) {
            await setCurrentDocumentContext({
              kind: "",
              clear: true,
              ...client(hidden),
            })
            return
          }
          const request = {
            kind: next.kind,
            ...(next.title && { title: next.title }),
            ...(next.mime && { mime: next.mime }),
            ...(next.path !== null && { path: next.path }),
            ...(next.url !== null && { url: next.url }),
            revision: next.revision,
            ...client(hidden),
            ...(next.selection
              ? { selection: next.selection }
              : delta && { clearSelection: true }),
          }
          if (delta) {
            try {
              await setCurrentDocumentContext(request)
              committedRevision.current = next.revision
              return
            } catch (error) {
              if (
                extractAppCommandError(error)?.code !== "snapshot_unavailable"
              )
                throw error
              // 宿主失去基线时，只为仍有效的最新选区补交一次完整缓冲。
              if (sequence !== fileSequence.current) return
            }
          }
          // 没有快照的查看器（干净文本、未抽取的资源、兜底元数据）由宿主按类型处理。
          await setCurrentDocumentContext(
            next.content === null
              ? { ...request, clearContent: true }
              : { ...request, content: next.content }
          )
          committedRevision.current = next.revision
        })
      void fileQueue.catch(() => {})
    }
    // 身份/可见性边界立即提交；只有同一编辑器的正文变更才防抖。
    if (
      previous?.id === next?.id &&
      previous?.path === next?.path &&
      previous?.url === next?.url &&
      next !== null &&
      !epochChanged &&
      !terminalId &&
      !next.selection &&
      previous?.content !== next.content
    ) {
      fileTimer.current = setTimeout(submit, 180)
    } else {
      submit()
    }
  }, [
    docId,
    path,
    url,
    title,
    mime,
    content,
    document_,
    selection,
    terminalId,
    visible,
    visibilityEpoch,
  ])

  // 每次全量上报各 tab 组正显示的终端；宿主据此判断调用方终端能否读阅读区，不依赖历史焦点。
  const visibleTerminalIds = visiblePanes.flatMap((p) => {
    const ref = projection.activeTabByPane[p]
    if (ref?.kind !== "primary") return []
    const tab = primaryTabs.find((t) => t.id === ref.id)
    return tab?.kind === "terminal" ? [tab.terminalId] : []
  })
  const visibleTerminalKey = visibleTerminalIds.join("\u0000")
  const lastTerminal = useRef<string | null>(null)
  const lastTerminalEpoch = useRef(-1)
  const terminalSequence = useRef(0)
  useEffect(() => {
    if (!isDesktop()) return
    const key = `${terminalId ?? ""}\u0001${visibleTerminalKey}`
    if (
      lastTerminal.current === key &&
      lastTerminalEpoch.current === visibilityEpoch
    )
      return
    lastTerminal.current = key
    lastTerminalEpoch.current = visibilityEpoch
    const hidden = !visible
    const visibleIds = visibleTerminalKey
      ? visibleTerminalKey.split("\u0000")
      : []
    const sequence = ++terminalSequence.current
    terminalQueue = terminalQueue
      .catch(() => {})
      .then(async () => {
        if (sequence !== terminalSequence.current) return
        await setCurrentWorkspaceTerminal(
          terminalId,
          visibleIds,
          client(hidden)
        )
      })
    void terminalQueue.catch(() => {})
  }, [terminalId, visibleTerminalKey, visible, visibilityEpoch])

  useEffect(
    () => () => {
      if (fileTimer.current !== null) clearTimeout(fileTimer.current)
      if (!isDesktop()) return
      const fileRevision = ++fileSequence.current
      const terminalRevision = ++terminalSequence.current
      const hidden = document.visibilityState === "hidden"
      lastFile.current = null
      lastFileEpoch.current = -1
      lastTerminal.current = null
      lastTerminalEpoch.current = -1
      fileQueue = fileQueue
        .catch(() => {})
        .then(() => {
          if (fileSequence.current === fileRevision) {
            return setCurrentDocumentContext({
              kind: "",
              clear: true,
              ...client(hidden),
            })
          }
        })
      terminalQueue = terminalQueue
        .catch(() => {})
        .then(() => {
          if (terminalSequence.current === terminalRevision)
            return setCurrentWorkspaceTerminal(null, [], client(hidden))
        })
      void fileQueue.catch(() => {})
      void terminalQueue.catch(() => {})
    },
    []
  )

  return null
}
