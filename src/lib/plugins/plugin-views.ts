import { create } from "zustand"
import { useDeviceSnapshotStore } from "@/lib/devices"
import { getTransport } from "@/lib/transport"
import {
  deviceLineState,
  deviceOf,
  hostPath,
  parseDeviceFolderId,
} from "@/lib/transport/device"

/**
 * 插件视图（docs/plugin-architecture.md §4.1 第 1 层）：插件脚本返回视图数据，宿主原生渲染。
 * 视图数据的类型与 `plugins/berth-plugin.d.ts` 的 `ViewResult` 一致；插件给的数据不可信，渲染时逐项容错。
 */

/** 一个启用的插件：版本，与后端脚本在哪台设备上跑（tool.json `runsOn`）。 */
export type PluginInfo = {
  id: string
  version: string
  /** `project`：项目所在的设备；`current`：正在使用的这台。 */
  runsOn: "project" | "current"
}

/** 启用插件声明的一个视图。 */
export type PluginView = {
  plugin: string
  id: string
  /** 字符串或 `{ "<语言>": "<标题>" }`。 */
  title: string | Record<string, string>
  /** data URL。 */
  icon?: string | null
  location: "sidebar" | "tab"
  /** 第 2 层页面（包内路径）；null 时是第 1 层脚本视图。 */
  page?: string | null
  permissions: string[]
  /** 工作区 tab 栏「+」菜单项：运行脚本，脚本返回 `{ path }`（绝对路径），宿主开成 tab。 */
  new?: {
    title: string | Record<string, string>
    script: string
    input: unknown
  }[]
}

/** 启用插件声明的一个编辑器（§4.2）：按后缀接管文件，页面在 iframe 里编辑内容。 */
export type PluginEditor = {
  plugin: string
  id: string
  title: string | Record<string, string>
  /** 小写、以 `.` 开头。 */
  suffixes: string[]
  /** 包内 html 路径。 */
  page: string
  /** 「新建文件」菜单项；新文件内容为空。 */
  new: { title: string | Record<string, string>; name: string }[]
  /** 页面能把文件渲染成图片（Markdown 嵌入）。 */
  embed: boolean
  permissions: string[]
}

/** 启用插件声明的一个划词菜单动作（§4）：选中文本时在胶囊菜单展示，点击运行脚本并渲染结果面板。 */
export type PluginSelectionAction = {
  plugin: string
  id: string
  title: string | Record<string, string>
  /** 宿主固定图标名（如 `languages`），或 data URL。 */
  icon?: string | null
  script: string
  hasSettings: boolean
}

/** 宿主的固定图标名（§4.1，只增不改）；图标组件在视图面板里对应。 */
export const VIEW_ICONS = [
  "star",
  "star-filled",
  "fork",
  "external-link",
  "copy",
  "book",
  "download",
  "folder-input",
  "link",
  "send",
] as const
export type ViewIcon = (typeof VIEW_ICONS)[number]

type ActionBase = {
  title: string
  icon?: ViewIcon
  inline?: "hover" | "always"
}

export type ViewAction = ActionBase &
  (
    | { type: "open-url"; url: string }
    | {
        type: "open-view"
        view: string
        params?: Record<string, string>
        tabTitle?: string
      }
    | { type: "script"; script: string; input?: unknown; refresh?: boolean }
    | { type: "copy"; text: string }
    | { type: "clone"; url: string; pickDirectory?: boolean }
    | { type: "send-to-agent"; text: string }
  )

export type Accessory = { text: string; icon?: ViewIcon; tooltip?: string }

export type ListItem = {
  id: string
  title: string
  subtitle?: string
  icon?: string
  accessories?: Accessory[]
  actions?: ViewAction[]
}

type Choice = { id: string; title: string; icon?: string }

export type ListView = {
  type: "list"
  filters?: Choice[]
  dropdown?: { items: Choice[] }
  note?: string
  searchable?: boolean
  items: ListItem[]
  empty?: string
}

export type DetailView = {
  type: "detail"
  title?: string
  markdown: string
  actions?: ViewAction[]
}

export type ViewResult = ListView | DetailView

type Project = { id: string; name: string; root: string } | null

type Request =
  | { type: "list" }
  | {
      type: "render"
      plugin: string
      view: string
      params: Record<string, string>
      filter: string | null
      dropdown: string | null
      locale: string
      refresh: boolean
      project: Project
    }
  | {
      type: "action"
      plugin: string
      script: string
      input: unknown
      project: Project
      runId?: string
    }
  | { type: "cancel"; runId: string }
  | {
      type: "call"
      plugin: string
      method: string
      params: unknown
      project: Project
    }

type Response =
  | {
      type: "list"
      /** 0.45 及更早的设备不给。 */
      plugins?: PluginInfo[]
      views: PluginView[]
      editors?: PluginEditor[]
      selectionActions?: PluginSelectionAction[]
    }
  | { type: "rendered"; view: unknown }
  | { type: "done"; result: unknown }

function pluginViews(request: Request, device = 0): Promise<Response> {
  return getTransport().call<Response>(
    "plugin_views",
    { request },
    device ? { device } : undefined
  )
}

const pluginInfo = (plugin: string) =>
  usePluginViewsStore.getState().plugins.find((item) => item.id === plugin)

/** 这个插件的后端在哪台设备上跑（0 为这台）：默认跟着项目走，声明了 `runsOn: "current"` 的总在这台。 */
export function pluginDevice(
  plugin: string,
  projectRoot: string | null | undefined
): number {
  return pluginInfo(plugin)?.runsOn === "current" ? 0 : deviceOf(projectRoot)
}

/** 插件要去的那台设备现在用不了它。 */
export type PluginProblem =
  | { kind: "offline"; device: number }
  | { kind: "missing"; device: number }
  | { kind: "version"; device: number; here: string; there: string }

/** 界面文字在 `PluginViews.<i18n_key>`（{@link describePluginError}）。 */
class PluginUnavailable extends Error {
  readonly code = "plugin_unavailable"
  readonly i18n_key: string
  readonly i18n_params: Record<string, string>
  constructor(problem: PluginProblem) {
    const device =
      useDeviceSnapshotStore
        .getState()
        .devices.find((item) => item.id === problem.device)?.name ?? ""
    super(`plugin unavailable on ${device || "the device"}: ${problem.kind}`)
    this.i18n_key = `problem.${problem.kind}`
    this.i18n_params =
      problem.kind === "version"
        ? { device, here: problem.here, there: problem.there }
        : { device }
  }
}

export const pluginProblemError = (problem: PluginProblem): Error =>
  new PluginUnavailable(problem)

/** 各设备上启用的插件 → 版本；旧版设备不报版本，为 null。只在对不上时重读。 */
const remotePlugins = new Map<number, Map<string, string | null>>()

async function readRemotePlugins(device: number) {
  const response = await pluginViews({ type: "list" }, device)
  const found = new Map<string, string | null>()
  if (response.type === "list") {
    for (const item of [
      ...response.views,
      ...(response.editors ?? []),
      ...(response.selectionActions ?? []),
    ])
      found.set(item.plugin, null)
    for (const item of response.plugins ?? []) found.set(item.id, item.version)
  }
  remotePlugins.set(device, found)
}

/** 那台设备能不能跑这个插件；能就是 null。插件由 Hub 同步，对不上通常等一会儿就好。 */
export async function findPluginProblem(
  plugin: string,
  device: number
): Promise<PluginProblem | null> {
  if (!device) return null
  const line = deviceLineState(device)
  if (line && !line.open && line.error != null)
    return { kind: "offline", device }
  const here = pluginInfo(plugin)?.version
  const compare = (): PluginProblem | null => {
    const known = remotePlugins.get(device)
    const there = known?.get(plugin)
    if (!known || there === undefined) return { kind: "missing", device }
    return here && there && here !== there
      ? { kind: "version", device, here, there }
      : null
  }
  if (!compare()) return null
  try {
    await readRemotePlugins(device)
  } catch (error) {
    if (deviceLineState(device)?.open) throw error
    return { kind: "offline", device }
  }
  return compare()
}

/** 可中断的运行 → 它在哪台设备上，中断要发到同一台。 */
const runDevices = new Map<string, number>()

/** 运行插件后端的唯一出口：定下设备、确认那台能跑，项目换成那台设备自己的说法。 */
async function runPluginBackend(
  request: Extract<Request, { plugin: string }>
): Promise<Response> {
  const { plugin, project } = request
  const device = pluginDevice(plugin, project?.root)
  const problem = await findPluginProblem(plugin, device)
  if (problem) throw new PluginUnavailable(problem)
  const runId = request.type === "action" ? request.runId : undefined
  if (runId) runDevices.set(runId, device)
  try {
    return await pluginViews(
      {
        ...request,
        project: project && {
          ...project,
          id: String(
            parseDeviceFolderId(Number(project.id))?.folderId ?? project.id
          ),
          root: hostPath(project.root),
        },
      },
      device
    )
  } finally {
    if (runId) runDevices.delete(runId)
  }
}

export async function renderPluginView(options: {
  plugin: string
  view: string
  params?: Record<string, string>
  filter: string | null
  dropdown?: string | null
  locale: string
  refresh?: boolean
  project: Project
}): Promise<ViewResult> {
  const response = await runPluginBackend({
    type: "render",
    params: {},
    dropdown: null,
    refresh: false,
    ...options,
  })
  if (response.type !== "rendered") throw new Error("unexpected response")
  return normalizeView(response.view)
}

export async function runPluginAction(options: {
  plugin: string
  script: string
  input: unknown
  project: Project
  /** 给了才可被 {@link cancelPluginAction} 中断。 */
  runId?: string
}): Promise<unknown> {
  const response = await runPluginBackend({ type: "action", ...options })
  return response.type === "done" ? response.result : null
}

/** 中断带 `runId` 的那次运行（页面 `scripts.run` 的 signal abort）。 */
export async function cancelPluginAction(runId: string): Promise<void> {
  await pluginViews({ type: "cancel", runId }, runDevices.get(runId))
}

/** 页面调用经宿主后端执行的命名空间（`storage`、`data`）。 */
export async function callPluginBackend(options: {
  plugin: string
  method: string
  params: unknown
  project: Project
}): Promise<unknown> {
  const response = await runPluginBackend({ type: "call", ...options })
  return response.type === "done" ? response.result : null
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined

const iconOf = (value: unknown): ViewIcon | undefined =>
  VIEW_ICONS.find((icon) => icon === value)

/** 插件给的图标 data URL；会拼进 CSS `url("…")`，带引号等字符的不收。 */
export const dataUrlIcon = (value: unknown): string | undefined =>
  typeof value === "string" && /^data:image\/[^"\\\s]+$/.test(value)
    ? value
    : undefined

const choicesOf = (value: unknown): Choice[] =>
  Array.isArray(value)
    ? value.flatMap((choice) => {
        const id = text(choice?.id)
        const title = text(choice?.title)
        return id && title
          ? [{ id, title, icon: dataUrlIcon(choice?.icon) }]
          : []
      })
    : []

function actionOf(value: unknown): ViewAction | null {
  if (!value || typeof value !== "object") return null
  const action = value as Record<string, unknown>
  const title = text(action.title)
  if (!title) return null
  const base: ActionBase = {
    title,
    icon: iconOf(action.icon),
    inline:
      action.inline === "hover" || action.inline === "always"
        ? action.inline
        : undefined,
  }
  switch (action.type) {
    case "open-url":
      return /^https?:\/\//.test(String(action.url ?? ""))
        ? { ...base, type: "open-url", url: String(action.url) }
        : null
    case "open-view": {
      const view = text(action.view)
      const params =
        action.params && typeof action.params === "object"
          ? Object.fromEntries(
              Object.entries(action.params).filter(
                (entry): entry is [string, string] =>
                  typeof entry[1] === "string"
              )
            )
          : undefined
      const tabTitle = text(action.tabTitle) ?? undefined
      return view
        ? { ...base, type: "open-view", view, params, tabTitle }
        : null
    }
    case "script": {
      const script = text(action.script)
      return script
        ? {
            ...base,
            type: "script",
            script,
            input: action.input,
            refresh: action.refresh === true,
          }
        : null
    }
    case "copy":
      return typeof action.text === "string"
        ? { ...base, type: "copy", text: action.text }
        : null
    case "clone":
      return /^(https?:\/\/|git@)/.test(String(action.url ?? ""))
        ? {
            ...base,
            type: "clone",
            url: String(action.url),
            pickDirectory: action.pickDirectory === true,
          }
        : null
    case "send-to-agent":
      return text(action.text)
        ? { ...base, type: "send-to-agent", text: String(action.text) }
        : null
    default:
      return null
  }
}

const actionsOf = (value: unknown): ViewAction[] =>
  Array.isArray(value) ? value.flatMap((action) => actionOf(action) ?? []) : []

/** 插件返回值 → 宿主认识的视图；不认识的条目、动作丢掉，视图类型不认识就报错。 */
export function normalizeView(value: unknown): ViewResult {
  const view = (value ?? {}) as Record<string, unknown>
  if (view.type === "detail") {
    return {
      type: "detail",
      title: text(view.title),
      markdown: typeof view.markdown === "string" ? view.markdown : "",
      actions: actionsOf(view.actions),
    }
  }
  if (view.type !== "list") {
    throw new Error(`unsupported view type: ${String(view.type)}`)
  }
  const dropdown = choicesOf(
    (view.dropdown as Record<string, unknown> | undefined)?.items
  )
  const items = Array.isArray(view.items)
    ? view.items.flatMap((raw): ListItem[] => {
        const item = (raw ?? {}) as Record<string, unknown>
        const id = text(item.id)
        const title = text(item.title)
        if (!id || !title) return []
        const accessories = Array.isArray(item.accessories)
          ? item.accessories.flatMap((accessory) =>
              text(accessory?.text)
                ? [
                    {
                      text: accessory.text,
                      icon: iconOf(accessory.icon),
                      tooltip: text(accessory.tooltip),
                    },
                  ]
                : []
            )
          : []
        return [
          {
            id,
            title,
            subtitle: text(item.subtitle),
            icon: text(item.icon),
            accessories,
            actions: actionsOf(item.actions),
          },
        ]
      })
    : []
  return {
    type: "list",
    filters: choicesOf(view.filters),
    dropdown: dropdown.length ? { items: dropdown } : undefined,
    note: text(view.note),
    searchable: view.searchable === true,
    items,
    empty: text(view.empty),
  }
}

/** 标题按当前语言挑，缺了取 `en`，再缺取第一个。 */
export function localizedTitle(
  title: PluginView["title"],
  locale: string
): string {
  if (typeof title === "string") return title
  return title[locale] ?? title.en ?? Object.values(title)[0] ?? ""
}

/**
 * 上次的渲染结果，按「插件 / 视图 / 筛选 / 下拉 / 参数」记：切回时先显示它，后台再重新渲染。
 * ponytail: 无上限，条目数 = 用户实际切过的组合数；插件多了再加 LRU。
 */
export const renderCache = new Map<string, ViewResult>()

export const pluginSidebarViewId = (view: { plugin: string; id: string }) =>
  `plugin:${view.plugin}/${view.id}` as const

const NO_SUFFIXES: string[] = []

/** 启用插件的视图、编辑器与划词动作；进入应用与离开设置（可能刚启停插件）时刷新。 */
export const usePluginViewsStore = create<{
  plugins: PluginInfo[]
  views: PluginView[]
  editors: PluginEditor[]
  selectionActions: PluginSelectionAction[]
  /** 所有编辑器的后缀（同一引用直到列表变化），给文件分类用。 */
  editorSuffixes: string[]
  load: () => Promise<void>
}>((set) => ({
  plugins: [],
  views: [],
  editors: [],
  selectionActions: [],
  editorSuffixes: NO_SUFFIXES,
  load: async () => {
    try {
      const response = await pluginViews({ type: "list" })
      if (response.type !== "list") return
      const editors = response.editors ?? []
      set({
        plugins: response.plugins ?? [],
        views: response.views,
        editors,
        selectionActions: response.selectionActions ?? [],
        editorSuffixes: editors.flatMap((editor) => editor.suffixes),
      })
    } catch {
      // 非桌面环境或命令不可用：没有插件视图。
      set({
        plugins: [],
        views: [],
        editors: [],
        selectionActions: [],
        editorSuffixes: NO_SUFFIXES,
      })
    }
  },
}))

/** 接管 `path` 的编辑器：后缀最长者优先（`.excalidraw.md` 先于 `.md`）。 */
export function editorForPath(
  editors: readonly PluginEditor[],
  path: string
): PluginEditor | null {
  const lower = path.toLowerCase()
  let best: PluginEditor | null = null
  let bestLength = 0
  for (const editor of editors) {
    for (const suffix of editor.suffixes) {
      if (suffix.length > bestLength && lower.endsWith(suffix)) {
        best = editor
        bestLength = suffix.length
      }
    }
  }
  return best
}
