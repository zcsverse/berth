"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import { usePluginErrorText } from "@/hooks/use-plugin-error-text"
import { onDataChanged, pluginTopic } from "@/lib/data-watch"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useRepoClone } from "@/hooks/use-repo-clone"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import { AgentRunStrip, useRunAgent } from "./agent-run"
import { PluginGate } from "./plugin-gate"
import { useOpenProjectSession } from "@/sessions/project/open-project-session"
import {
  localizedTitle,
  renderPluginView,
  usePluginViewsStore,
  type PluginView,
} from "@/lib/plugins/plugin-views"
import type { PluginPageWorkspaceTab } from "@/lib/files/file-workspace-tab"
import {
  connectPluginPage,
  pluginAssetUrl,
  pluginFrameSandbox,
  type PageConnection,
  type PageHost,
} from "@/lib/plugins/plugin-page"
import {
  hasFileTreeDragType,
  readFileTreeDragPayload,
} from "@/lib/files/file-tree-dnd"
import { isPathUnderRoot } from "@/lib/files/file-open-target"
import { SidebarHeaderTabs } from "@/components/layout/sidebar/sidebar-header"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { cn } from "@/lib/utils"

/**
 * 插件页面（第 2 层）的 iframe：无边框透明背景，主题变量、按键、调用由 `connectPluginPage` 接上。
 * 编辑器页面另有：外部改写时发 `editor.externalChange`。从文件树拖进来时盖一层接住 drop，编辑器转成
 * `editor.drop`、侧栏视图转成 `view.drop`（iframe 里收不到宿主文档的拖放）。
 */
export function PluginPageFrame({
  page,
  host: baseHost,
  externalContent,
  acceptFileDrop = false,
  deferReveal = false,
  title,
  headerTab,
  editorPath,
}: {
  /** 包内 html 路径。 */
  page: string
  headerTab?: string
  editorPath?: string | null
  host: PageHost
  /** 编辑器：文件当前内容；不是页面自己交来的就推给页面。 */
  externalContent?: string
  acceptFileDrop?: boolean
  /** 页面画好首屏才显示，加载中的空白（主题下发前还可能是不透明底色）不露出来。 */
  deferReveal?: boolean
  title: string
}) {
  const errorText = usePluginErrorText()
  const host = useMemo(
    () => ({ ...baseHost, errorText }),
    [baseHost, errorText]
  )
  const [revealed, setRevealed] = useState(!deferReveal)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const connection = useRef<PageConnection | null>(null)
  const hostRef = useRef(host)
  // 页面最近交来的内容（与外部改写区分）
  const lastPageContent = useRef<string | null>(
    host.context.kind === "editor" ? host.context.content : null
  )
  // 文件当前内容：新连接按它补推（握手给的是打开时的快照，之前推的那次可能随旧连接一起丢了）
  const latestContent = useRef(externalContent)

  useEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const linked = connectPluginPage(
      frame,
      {
        ...hostRef.current,
        onChange: (content) => {
          lastPageContent.current = content
          hostRef.current.onChange?.(content)
        },
      },
      () => setRevealed(true)
    )
    connection.current = linked
    // 新连接的页面从握手内容开始；文件已不同（加载完才到、开发模式 effect 重挂）就补推一次
    const context = hostRef.current.context
    lastPageContent.current = context.kind === "editor" ? context.content : null
    const latest = latestContent.current
    if (
      latest !== undefined &&
      lastPageContent.current !== null &&
      latest !== lastPageContent.current
    ) {
      lastPageContent.current = latest
      linked.send("editor.externalChange", { content: latest })
    }
    return () => {
      linked.dispose()
      connection.current = null
    }
  }, [host.plugin, page])

  useEffect(() => {
    hostRef.current = host
    connection.current?.update({
      ...host,
      onChange: (content) => {
        lastPageContent.current = content
        hostRef.current.onChange?.(content)
      },
    })
  }, [host])

  useEffect(() => {
    latestContent.current = externalContent
    if (externalContent === undefined) return
    if (externalContent === lastPageContent.current) return
    lastPageContent.current = externalContent
    connection.current?.send("editor.externalChange", {
      content: externalContent,
    })
  }, [externalContent])

  // 脚本、Agent 或别的设备改了插件数据
  useEffect(
    () =>
      onDataChanged(pluginTopic(host.plugin), () =>
        connection.current?.send("storage.change", {})
      ),
    [host.plugin]
  )

  useEffect(() => {
    if (headerTab) connection.current?.send("ui.headerTab", { id: headerTab })
  }, [headerTab])

  useEffect(() => {
    connection.current?.send("view.editorChange", {})
  }, [editorPath])

  // 文件树拖动期间才盖层，平时鼠标事件直达页面
  const [treeDragging, setTreeDragging] = useState(false)
  useEffect(() => {
    if (!acceptFileDrop) return
    const start = (event: globalThis.DragEvent) => {
      if (hasFileTreeDragType(event.dataTransfer)) setTreeDragging(true)
    }
    const end = () => setTreeDragging(false)
    window.addEventListener("dragstart", start)
    window.addEventListener("dragend", end)
    window.addEventListener("drop", end)
    return () => {
      window.removeEventListener("dragstart", start)
      window.removeEventListener("dragend", end)
      window.removeEventListener("drop", end)
    }
  }, [acceptFileDrop])

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    setTreeDragging(false)
    const payload = readFileTreeDragPayload(event.dataTransfer)
    const rect = frameRef.current?.getBoundingClientRect()
    if (!payload || !rect) return
    event.preventDefault()
    const root = hostRef.current.root
    const path =
      root && isPathUnderRoot(payload.absPath, root)
        ? payload.absPath.slice(root.replace(/[\\/]+$/, "").length + 1)
        : payload.absPath
    const method =
      hostRef.current.context.kind === "editor" ? "editor.drop" : "view.drop"
    connection.current?.send(method, {
      name: payload.name,
      kind: payload.kind,
      path,
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    })
  }

  return (
    <div className="relative h-full w-full">
      <iframe
        ref={frameRef}
        title={title}
        src={pluginAssetUrl(host.plugin, page)}
        sandbox={pluginFrameSandbox()}
        allow="clipboard-read; clipboard-write"
        className={cn(
          "block h-full w-full border-0 bg-transparent",
          !revealed && "invisible"
        )}
      />
      {treeDragging && (
        <div
          className="absolute inset-0"
          onDragOver={(event) => {
            if (!hasFileTreeDragType(event.dataTransfer)) return
            event.preventDefault()
            event.dataTransfer.dropEffect = "copy"
          }}
          onDrop={handleDrop}
        />
      )}
    </div>
  )
}

/** 插件页面共用的视图打开与仓库克隆能力（给 `ui.openView` / `ui.cloneRepo` 使用）。 */
function usePluginPageActions(plugin: string) {
  const locale = useLocale()
  const tViews = useTranslations("PluginViews")
  const errorText = usePluginErrorText()
  const { activeFolder } = useActiveFolder()
  const { openPluginPageTab, openReadonlyTextPreview } =
    useWorkspaceRuntimeActions()
  const { clone, dialog } = useRepoClone()

  const openView = useCallback(
    async ({
      view,
      params,
      tabTitle,
    }: {
      view: string
      params: Record<string, string>
      tabTitle?: string
    }) => {
      const target = usePluginViewsStore
        .getState()
        .views.find((item) => item.plugin === plugin && item.id === view)
      if (!target) {
        throw new Error(`view ${plugin}/${view} not found`)
      }
      const fallbackTitle = localizedTitle(target.title, locale) || view
      const title = tabTitle ?? fallbackTitle
      if (target.page) {
        openPluginPageTab({
          plugin,
          viewId: target.id,
          page: target.page,
          params,
          title,
          description: fallbackTitle,
          permissions: target.permissions,
          icon: target.icon,
          lifetime: "global",
        })
        return
      }
      const id = `plugin-view:${plugin}/${view}?${new URLSearchParams(params)}`
      const open = (nextTitle: string, content: string) =>
        openReadonlyTextPreview({
          id,
          title: nextTitle,
          path: `${view}.md`,
          content,
          lifetime: "global",
        })
      open(title, tViews("loading"))
      const project = activeFolder
        ? {
            id: String(activeFolder.id),
            name: activeFolder.name,
            root: activeFolder.path,
          }
        : null
      const result = await renderPluginView({
        plugin,
        view,
        params,
        filter: null,
        locale,
        project,
      }).catch((err) => {
        open(title, tViews("failed", { error: errorText(err) }))
        throw err
      })
      if (result.type !== "detail") {
        open(title, tViews("tabNeedsDetail"))
        return
      }
      open(result.title ?? title, result.markdown)
    },
    [
      plugin,
      locale,
      activeFolder,
      openPluginPageTab,
      openReadonlyTextPreview,
      tViews,
      errorText,
    ]
  )

  const cloneRepo = useCallback(
    (url: string, options?: { pickDirectory?: boolean }) =>
      clone(url, { pickDirectory: options?.pickDirectory }),
    [clone]
  )

  return { openView, cloneRepo, dialog }
}

/** 侧栏的第 2 层视图：`files.*` 与 `env.project` 取当前项目。 */
export function PluginSidebarPage({
  view,
  active,
}: {
  view: PluginView
  /** 切走后页面保持挂载只隐藏；标题栏标签经 portal 渲染在外面，只在当前视图时挂 */
  active: boolean
}) {
  const { activeFolder } = useActiveFolder()
  const locale = useLocale()
  const { openFilePreview } = useWorkspaceRuntimeActions()
  const { send: sendToAgent } = useSendToAgent()
  const runAgent = useRunAgent(activeFolder?.id ?? null, view.plugin)
  const {
    openView,
    cloneRepo,
    dialog: cloneDialog,
  } = usePluginPageActions(view.plugin)
  // 打开会话的函数每次渲染都是新的：经 ref 取最新的，免得每次渲染都换页面的宿主。
  const openSession = useOpenProjectSession(activeFolder?.id ?? 0)
  const openSessionRef = useRef(openSession)
  useEffect(() => {
    openSessionRef.current = openSession
  })
  const [header, setHeader] = useState<{
    tabs: { id: string; label: string; icon?: string }[]
    value: string
  }>({ tabs: [], value: "" })
  const setHeaderTabs = useCallback(
    (tabs: { id: string; label: string; icon?: string }[], value: string) =>
      setHeader({ tabs, value }),
    []
  )
  const activePath = useWorkspaceFileStore(
    (state) =>
      state.fileTabs.find((tab) => tab.id === state.activeFileTabId)?.path ??
      null
  )
  const host = useMemo<PageHost>(
    () => ({
      plugin: view.plugin,
      permissions: view.permissions,
      root: activeFolder?.path ?? null,
      project: activeFolder
        ? {
            id: String(activeFolder.id),
            name: activeFolder.name,
            root: activeFolder.path,
          }
        : null,
      locale,
      context: { kind: "view", id: view.id, params: {} },
      activeEditorPath: () => {
        const state = useWorkspaceFileStore.getState()
        return (
          state.fileTabs.find((tab) => tab.id === state.activeFileTabId)
            ?.path ?? null
        )
      },
      setHeaderTabs,
      openFile: (path) => void openFilePreview(path),
      notify: (message, kind) =>
        kind === "error" ? toast.error(message) : toast(message),
      sendToAgent: (text) => void sendToAgent(text),
      runAgent,
      openView,
      cloneRepo,
      openSession: activeFolder
        ? (session) => void openSessionRef.current(session)
        : undefined,
    }),
    [
      view,
      activeFolder,
      locale,
      openFilePreview,
      sendToAgent,
      runAgent,
      setHeaderTabs,
      openView,
      cloneRepo,
    ]
  )
  return (
    <>
      {active && header.tabs.length ? (
        <SidebarHeaderTabs
          tabs={header.tabs}
          value={header.value}
          onChange={(value) => setHeader((current) => ({ ...current, value }))}
        />
      ) : null}
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">
          {/* 页面只在载入时读项目：换项目要重新载入 */}
          <PluginGate plugin={view.plugin}>
            <PluginPageFrame
              key={activeFolder?.id ?? ""}
              page={view.page ?? ""}
              host={host}
              acceptFileDrop
              deferReveal
              title={localizedTitle(view.title, locale)}
              headerTab={header.value}
              editorPath={activePath}
            />
          </PluginGate>
        </div>
        <AgentRunStrip
          folderId={activeFolder?.id ?? null}
          plugin={view.plugin}
        />
      </div>
      {cloneDialog}
    </>
  )
}

/** 阅读区工作区标签页里的第 2 层页面视图（`location: "tab"` + `page`）。 */
export function PluginTabPage({ tab }: { tab: PluginPageWorkspaceTab }) {
  const { activeFolder } = useActiveFolder()
  const locale = useLocale()
  const { openFilePreview } = useWorkspaceRuntimeActions()
  const { send: sendToAgent } = useSendToAgent()
  const runAgent = useRunAgent(activeFolder?.id ?? null, tab.plugin)
  const {
    openView,
    cloneRepo,
    dialog: cloneDialog,
  } = usePluginPageActions(tab.plugin)
  const openSession = useOpenProjectSession(activeFolder?.id ?? 0)
  const openSessionRef = useRef(openSession)
  useEffect(() => {
    openSessionRef.current = openSession
  })
  const liveView = usePluginViewsStore(
    (state) =>
      state.views.find(
        (view) => view.plugin === tab.plugin && view.id === tab.viewId
      ) ?? null
  )
  const page = liveView?.page ?? tab.page
  const permissions = liveView?.permissions ?? tab.permissions
  const host = useMemo<PageHost>(
    () => ({
      plugin: tab.plugin,
      permissions,
      root: activeFolder?.path ?? null,
      project: activeFolder
        ? {
            id: String(activeFolder.id),
            name: activeFolder.name,
            root: activeFolder.path,
          }
        : null,
      locale,
      context: { kind: "view", id: tab.viewId, params: tab.params },
      openFile: (path) => void openFilePreview(path),
      notify: (message, kind) =>
        kind === "error" ? toast.error(message) : toast(message),
      sendToAgent: (text) => void sendToAgent(text),
      runAgent,
      openView,
      cloneRepo,
      openSession: activeFolder
        ? (session) => void openSessionRef.current(session)
        : undefined,
    }),
    [
      runAgent,
      tab.plugin,
      tab.viewId,
      tab.params,
      permissions,
      activeFolder,
      locale,
      openFilePreview,
      sendToAgent,
      openView,
      cloneRepo,
    ]
  )
  return (
    <>
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">
          <PluginGate plugin={tab.plugin}>
            <PluginPageFrame
              page={page}
              host={host}
              deferReveal
              title={tab.title}
            />
          </PluginGate>
        </div>
        <AgentRunStrip
          folderId={activeFolder?.id ?? null}
          plugin={tab.plugin}
        />
      </div>
      {cloneDialog}
    </>
  )
}
