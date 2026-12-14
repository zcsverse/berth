"use client"

import { memo, useMemo, useRef, useState, type ReactNode } from "react"
import { Plus, Settings } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import { useWorkspaceLayoutProjection } from "@/hooks/workspace/use-workspace-layout"
import { WorkspaceTabShell } from "@/components/tabs/workspace-tab-shell"
import {
  PANE_POPOVER_FIT,
  TAB_TOOLBAR_BUTTON,
  usePaneBoundary,
  WorkspaceTabStrip,
} from "@/components/tabs/workspace-tab-strip"
import { Input } from "@/components/ui/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { createFileTreeEntry } from "@/lib/api"
import {
  createFileFromPreset,
  listFileCreationPresets,
  type FileCreationPreset,
} from "@/lib/files/file-creation-registry"
import type { WorkspaceFileOpenOptions } from "@/lib/workspace/workspace-runtime"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import {
  localizedTitle,
  runPluginAction,
  usePluginViewsStore,
  type PluginView,
} from "@/lib/plugins/plugin-views"
import { workspaceTabKey } from "@/lib/workspace/workspace-tab-placement"
import { createTask } from "@/lib/agent/berth-tasks"
import { useAppUiStore } from "@/stores/app-ui-store"
import {
  looksLikeBrowserUrl,
  normalizeBrowserUrl,
  openBrowserTab,
} from "@/components/browser/browser-actions"
import { openExternalUrl } from "@/lib/platform"
import { useBuiltinBrowserAvailable } from "@/lib/desktop/platform"
import { showProjectHome } from "@/lib/workspace/project-home"
import { cn } from "@/lib/utils"
import {
  AuxPanelToggleButton,
  SidebarToggleButton,
  TAB_BAR_TOGGLE,
  useInlineMobileChrome,
} from "@/components/layout/chrome/folder-title-bar"
import { StatusBarAlerts } from "@/components/layout/status-bar/status-bar-alerts"

// Desktop main-workspace tab strip. Settings, once opened, shows as a fixed tab
// next to the home tab so it can be switched back to.
export const FileWorkspaceTabBar = memo(function FileWorkspaceTabBar() {
  const activeKey = useWorkspaceLayoutProjection(({ activeTabByPane }) =>
    activeTabByPane.files ? workspaceTabKey(activeTabByPane.files) : ""
  )
  const {
    isOpen: settingsOpen,
    isActive: settingsActive,
    openSettings,
    closeSettings,
  } = useSettingsWorkspace()
  const inlineChrome = useInlineMobileChrome()
  const tHome = useTranslations("ProjectHome")
  const tSettings = useTranslations("SettingsShell")
  const tTabs = useTranslations("Folder.tabs")
  const homeOver = useAppUiStore((state) => state.projectHomeOver)
  const homeShown = activeKey === "" || homeOver === activeKey
  // 「空间」tab（软件图标）：固定在条首、不可关闭，点它切到空间首页（群对话）；设置激活时首页盖在设置上，设置 tab 留着。
  const showHome = showProjectHome
  // 与 Agent tab 同一外壳的图标 tab，固定在条首；尾部带全部标签菜单。新建文件跟在最后一个 tab 后面。
  const homeTab = (tabListMenu: ReactNode) => (
    <div role="tablist" className="flex shrink-0 items-stretch pl-2 pt-1.5">
      {inlineChrome && (
        <div className="flex shrink-0 items-center pb-1.5 pr-1">
          <SidebarToggleButton className={TAB_BAR_TOGGLE} />
        </div>
      )}
      <WorkspaceTabShell
        dataAttributes={{ "data-home-tab": "" }}
        fit
        active={homeShown}
        title={tHome("home")}
        ariaLabel={tHome("home")}
        closeLabel=""
        onSelect={showHome}
        icon={
          // eslint-disable-next-line @next/next/no-img-element -- 静态导出，直接引用软件图标
          <img
            src="/icon-32x32.png"
            alt=""
            className={cn(
              "size-4 transition-opacity",
              !homeShown && "opacity-70 group-hover/tab:opacity-100"
            )}
          />
        }
        label={null}
        actions={tabListMenu}
      />
      {settingsOpen && (
        <WorkspaceTabShell
          dataAttributes={{ "data-settings-tab": "" }}
          fit
          active={settingsActive}
          title={tSettings("title")}
          ariaLabel={tSettings("title")}
          closeLabel={tTabs("close")}
          onSelect={() => openSettings()}
          onClose={closeSettings}
          icon={<Settings className="size-4" />}
          label={tSettings("title")}
        />
      )}
    </div>
  )

  return (
    <WorkspaceTabStrip
      pane="files"
      className="w-full"
      leadingTabs={homeTab}
      afterTabs={<NewFileButton />}
      trailing={
        inlineChrome ? (
          <>
            <StatusBarAlerts
              hideWhenEmpty
              className="h-9 rounded-md px-1.5 hover:bg-accent"
            />
            <AuxPanelToggleButton className={TAB_BAR_TOGGLE} />
          </>
        ) : null
      }
    />
  )
})

function NewFileMenuRow({
  label,
  ext,
  title,
  disabled,
  onClick,
}: {
  label: string
  ext?: string
  title?: string
  disabled: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent disabled:opacity-50"
    >
      <span className="truncate">{label}</span>
      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
        {ext}
      </span>
    </button>
  )
}

/** 在当前项目根目录新建文件并打开：输入完整文件名，或点预设类型。 */
function NewFileButton() {
  const t = useTranslations("Folder.fileTreeTab")
  const { activeFolder } = useActiveFolder()
  const { openFilePreview, openTaskTab } = useWorkspaceRuntimeActions()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState("")
  const [creating, setCreating] = useState(false)
  // 点了「待办」但还没写：输入框改成写想法，回车记成待办
  const [todoMode, setTodoMode] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const { trackTrigger, content: paneContent } = usePaneBoundary()
  const builtinBrowserAvailable = useBuiltinBrowserAvailable()
  const locale = useLocale()
  const editors = usePluginViewsStore((state) => state.editors)
  const views = usePluginViewsStore((state) => state.views)
  const presets = useMemo<FileCreationPreset[]>(
    () =>
      listFileCreationPresets({
        editors,
        locale,
        translateBuiltin: (key) => t(`createDialog.${key}`),
      }),
    [editors, locale, t]
  )
  if (!activeFolder) return null

  const createAndOpen = async (
    make: () => Promise<string>,
    options: (path: string) => WorkspaceFileOpenOptions | undefined
  ) => {
    setCreating(true)
    try {
      const path = await make()
      setOpen(false)
      setName("")
      void openFilePreview(path, options(path))
    } catch (error) {
      toast.error(t("toasts.createFailed"), {
        description: toErrorMessage(error),
      })
    } finally {
      setCreating(false)
    }
  }

  const create = (preset?: FileCreationPreset) => {
    const trimmed = name.trim()
    if (!trimmed && !preset) return
    // 直接输入网址或本地端口（如 https://...、localhost:3000、:5173）时直开浏览器 Tab；
    // 内置浏览器不可用时自动退回系统默认浏览器。
    if (!preset && looksLikeBrowserUrl(trimmed)) {
      setOpen(false)
      setName("")
      if (builtinBrowserAvailable) {
        openBrowserTab(trimmed)
      } else {
        void openExternalUrl(normalizeBrowserUrl(trimmed))
      }
      return
    }
    return createAndOpen(
      () =>
        // 预设：填了名字就用它（去掉重复的后缀），否则用默认名；重名自动加序号
        preset
          ? createFileFromPreset(activeFolder.path, preset, trimmed)
          : createFileTreeEntry(activeFolder.path, "", trimmed, "file"),
      () => ({ folderId: activeFolder.id })
    )
  }

  // 待办：写的那句话就是想法原话（也作标题），建成「想法」后在任务页打开；不写不建
  const createTodo = async () => {
    const idea = name.trim()
    if (!idea) return
    const title = idea.split("\n")[0].slice(0, 60)
    setCreating(true)
    try {
      const response = await createTask(activeFolder.id, { title, idea })
      if (!response.ok) throw new Error(response.error.message)
      setOpen(false)
      setName("")
      setTodoMode(false)
      openTaskTab({
        folderId: activeFolder.id,
        taskDirName: response.result.taskDirName,
        title,
      })
    } catch (error) {
      toast.error(t("toasts.createFailed"), {
        description: toErrorMessage(error),
      })
    } finally {
      setCreating(false)
    }
  }

  // 插件视图的 `new`：文件由插件脚本建（位置、内容它定），可能不在当前项目里
  const createFromPlugin = (
    plugin: string,
    item: NonNullable<PluginView["new"]>[number]
  ) =>
    createAndOpen(
      async () => {
        const result = await runPluginAction({
          plugin,
          script: item.script,
          input: item.input,
          project: {
            id: String(activeFolder.id),
            name: activeFolder.name,
            root: activeFolder.path,
          },
        })
        const path = (result as { path?: unknown } | null)?.path
        if (typeof path !== "string") {
          throw new Error(`${plugin}: ${item.script} returned no path`)
        }
        return path
      },
      () => undefined
    )

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setTodoMode(false)
      }}
    >
      <PopoverTrigger asChild>
        <button
          ref={trackTrigger}
          type="button"
          className={TAB_TOOLBAR_BUTTON}
          title={t("createDialog.newFile")}
          aria-label={t("createDialog.newFile")}
        >
          <Plus className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        {...paneContent}
        className={cn("w-64 p-2", PANE_POPOVER_FIT)}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void (todoMode ? createTodo() : create())
          }}
        >
          <Input
            ref={input}
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={creating}
            placeholder={t(
              todoMode
                ? "createDialog.todoPlaceholder"
                : "createDialog.placeholderFile"
            )}
            aria-label={t("createDialog.newFile")}
          />
        </form>
        <div className="mt-1.5 flex flex-col">
          {presets.map((preset) => (
            <NewFileMenuRow
              key={preset.key}
              label={preset.label}
              ext={preset.ext}
              title={t("createDialog.presetHint")}
              disabled={creating}
              onClick={() => void create(preset)}
            />
          ))}
          {builtinBrowserAvailable && (
            <NewFileMenuRow
              label={t("createDialog.browser")}
              ext="http://"
              disabled={creating}
              onClick={() => {
                const target = name.trim()
                setOpen(false)
                setName("")
                openBrowserTab(target)
              }}
            />
          )}
          <NewFileMenuRow
            label={t("createDialog.todo")}
            disabled={creating}
            onClick={() => {
              if (name.trim()) return void createTodo()
              setTodoMode(true)
              input.current?.focus()
            }}
          />
          {views.flatMap((view) =>
            (view.new ?? []).map((item) => (
              <NewFileMenuRow
                key={`${view.plugin}/${view.id}/${item.script}`}
                label={localizedTitle(item.title, locale)}
                ext={
                  editors.find((editor) => editor.plugin === view.plugin)
                    ?.suffixes[0]
                }
                disabled={creating}
                onClick={() => void createFromPlugin(view.plugin, item)}
              />
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
