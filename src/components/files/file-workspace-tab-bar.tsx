"use client"

import { memo, useMemo, useRef, useState, type ReactNode } from "react"
import { Plus } from "lucide-react"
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
import { createUniqueRootFile } from "@/lib/files/create-unique-root-file"
import type { WorkspaceFileOpenOptions } from "@/lib/workspace/workspace-runtime"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import {
  localizedTitle,
  runPluginAction,
  usePluginViewsStore,
  type PluginEditor,
  type PluginView,
} from "@/lib/plugins/plugin-views"
import { workspaceTabKey } from "@/lib/workspace/workspace-tab-placement"
import { createTask } from "@/lib/agent/berth-tasks"
import { useAppUiStore } from "@/stores/app-ui-store"
import { showProjectHome } from "@/lib/workspace/project-home"
import { cn } from "@/lib/utils"
import {
  AuxPanelToggleButton,
  SidebarToggleButton,
  TAB_BAR_TOGGLE,
  useInlineMobileChrome,
} from "@/components/layout/chrome/folder-title-bar"

// Desktop main-workspace tab strip. Settings is a mode entered from the
// activity bar, not a tab here.
export const FileWorkspaceTabBar = memo(function FileWorkspaceTabBar() {
  const activeKey = useWorkspaceLayoutProjection(({ activeTabByPane }) =>
    activeTabByPane.files ? workspaceTabKey(activeTabByPane.files) : ""
  )
  const { isActive: settingsActive, closeSettings } = useSettingsWorkspace()
  const inlineChrome = useInlineMobileChrome()
  const tHome = useTranslations("ProjectHome")
  const homeOver = useAppUiStore((state) => state.projectHomeOver)
  const homeShown =
    !settingsActive && (activeKey === "" || homeOver === activeKey)
  // 「空间」tab（软件图标）：固定在条首、不可关闭，点它切到空间首页（群对话）；在设置里点它先退出设置。
  const showHome = () => {
    if (settingsActive) closeSettings()
    showProjectHome()
  }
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
          <AuxPanelToggleButton className={TAB_BAR_TOGGLE} />
        ) : null
      }
    />
  )
})

// 一键新建的预设：空文件即空白笔记；插件编辑器的 `new` 接在后面（空文件即空画板等）
const FILE_PRESETS = [
  { key: "markdown", stem: "untitled", ext: ".md" },
] as const

type FilePreset = { key: string; label: string; stem: string; ext: string }

/** 插件编辑器的 `new`：文件名按编辑器后缀切成 stem + ext（`drawing.excalidraw.md`）。 */
function pluginFilePresets(
  editors: readonly PluginEditor[],
  locale: string
): FilePreset[] {
  return editors.flatMap((editor) =>
    editor.new.map((file) => {
      const lower = file.name.toLowerCase()
      const suffix =
        editor.suffixes
          .filter((candidate) => lower.endsWith(candidate))
          .sort((a, b) => b.length - a.length)[0] ??
        (file.name.includes(".") ? file.name.slice(file.name.indexOf(".")) : "")
      return {
        key: `${editor.plugin}/${editor.id}/${file.name}`,
        label: localizedTitle(file.title, locale),
        stem:
          file.name.slice(0, file.name.length - suffix.length) || "untitled",
        ext: file.name.slice(file.name.length - suffix.length),
      }
    })
  )
}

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
  const locale = useLocale()
  const editors = usePluginViewsStore((state) => state.editors)
  const views = usePluginViewsStore((state) => state.views)
  const presets = useMemo<FilePreset[]>(
    () => [
      ...FILE_PRESETS.map((preset) => ({
        ...preset,
        label: t(`createDialog.${preset.key}`),
      })),
      ...pluginFilePresets(editors, locale),
    ],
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

  const create = (preset?: FilePreset) => {
    const trimmed = name.trim()
    if (!trimmed && !preset) return
    return createAndOpen(
      () =>
        // 预设：填了名字就用它（去掉重复的后缀），否则用默认名；重名自动加序号
        preset
          ? createUniqueRootFile(
              activeFolder.path,
              (trimmed.endsWith(preset.ext)
                ? trimmed.slice(0, -preset.ext.length)
                : trimmed) || preset.stem,
              preset.ext
            )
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
