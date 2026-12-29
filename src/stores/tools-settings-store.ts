import { create } from "zustand"
import {
  checkToolUpdate,
  getPreviewToolStatus,
  installPreviewTool,
} from "@/lib/api"
import { useAgentProfilesStore } from "@/hooks/use-agent-profiles"
import { toErrorMessage } from "@/lib/app-error"
import { getTransport } from "@/lib/transport"
import { randomUUID } from "@/lib/utils"
import { toolAssets, type ToolCatalogEntry } from "@/lib/transport/tool-assets"
import type {
  PreviewInstallEvent,
  PreviewToolInfo,
  ToolUpdateCheck,
} from "@/lib/types"

/** 一次运行内的“最新版本”查询结果；null = 插件没声明 latest。 */
export type UpdateCheckEntry = ToolUpdateCheck | null | { error: string }

/** 插件声明的程序检测结果；null = 插件没声明 org.berth.install。 */
export type ProgramEntry = PreviewToolInfo | null | { error: string }

/** 进行中或刚失败的安装 / 更新。 */
export interface InstallRun {
  running: boolean
  /** 安装脚本最近一行输出。 */
  log: string | null
  error: string | null
}

const IDLE_RUN: InstallRun = { running: false, log: null, error: null }

/**
 * 设置 → 工具 页当前选中的插件，以及各插件程序的检测 / 更新缓存。放在页面外：
 * 命令（如“Git 与 GitHub 账号”）能先选中再打开页面；列表、详情、启动栏共用一份结果。
 */
export const useToolsSettingsStore = create<{
  selectedToolId: string | null
  selectTool: (id: string | null) => void
  /** 外部请求直达某插件详情页的指定标签（如划词面板点「设置」→ `config`），消费后清空。 */
  desiredTab: "overview" | "config" | null
  openToolConfig: (id: string) => void
  consumeDesiredTab: () => "overview" | "config" | null
  /**
   * 仓库里各插件的版本，键是来源；一次运行内没查过为 null。来自插件仓库，
   * 打开仓库页或点「检查更新」时换成新的。
   */
  latestPlugins: Record<string, string> | null
  setLatestPlugins: (entries: ToolCatalogEntry[]) => void
  /** 读一遍插件仓库（要联网）；返回读不到的仓库的原因。 */
  checkPlugins: () => Promise<string | null>
  programs: Record<string, ProgramEntry>
  setProgram: (id: string, entry: ProgramEntry) => void
  /** 本地检测（跑一次 `--version`），刷新时重跑。 */
  loadProgram: (id: string) => Promise<void>
  /** 按插件缓存，避免每次切换都联网；更新后清掉对应项重查。 */
  updateChecks: Record<string, UpdateCheckEntry>
  setUpdateCheck: (id: string, entry: UpdateCheckEntry | undefined) => void
  checkUpdate: (id: string) => Promise<void>
  installs: Record<string, InstallRun>
  /** 安装（运行包内脚本）或更新（程序自带命令，没有时退回脚本）；完成后重查最新版本。 */
  runInstall: (id: string, update: boolean) => Promise<void>
}>((set, get) => ({
  selectedToolId: null,
  selectTool: (id) => set({ selectedToolId: id }),
  desiredTab: null,
  openToolConfig: (id) => set({ selectedToolId: id, desiredTab: "config" }),
  consumeDesiredTab: () => {
    const tab = get().desiredTab
    if (tab !== null) set({ desiredTab: null })
    return tab
  },
  latestPlugins: null,
  setLatestPlugins: (entries) =>
    set({
      latestPlugins: Object.fromEntries(
        entries.flatMap(({ source, version }) =>
          version ? [[source, version]] : []
        )
      ),
    }),
  checkPlugins: async () => {
    try {
      const response = await toolAssets({ type: "catalog" })
      if (response.type !== "catalog") return null
      get().setLatestPlugins(response.plugins)
      const failed = response.repositories?.find((repo) => repo.error)
      return failed ? `${failed.name}: ${failed.error}` : null
    } catch (cause) {
      return toErrorMessage(cause)
    }
  },
  programs: {},
  setProgram: (id, entry) =>
    set((state) => ({ programs: { ...state.programs, [id]: entry } })),
  loadProgram: async (id) => {
    let entry: ProgramEntry
    try {
      entry = await getPreviewToolStatus(id)
    } catch (cause) {
      entry = { error: toErrorMessage(cause) }
    }
    get().setProgram(id, entry)
  },
  updateChecks: {},
  setUpdateCheck: (id, entry) =>
    set((state) => {
      const updateChecks = { ...state.updateChecks }
      if (entry === undefined) delete updateChecks[id]
      else updateChecks[id] = entry
      return { updateChecks }
    }),
  checkUpdate: async (id) => {
    let entry: UpdateCheckEntry
    try {
      entry = await checkToolUpdate(id)
    } catch (cause) {
      entry = { error: toErrorMessage(cause) }
    }
    get().setUpdateCheck(id, entry)
  },
  installs: {},
  runInstall: async (id, update) => {
    if (get().installs[id]?.running) return
    const patch = (run: Partial<InstallRun>) =>
      set((state) => ({
        installs: {
          ...state.installs,
          [id]: { ...(state.installs[id] ?? IDLE_RUN), ...run },
        },
      }))
    const taskId = randomUUID()
    patch({ running: true, log: null, error: null })
    const unsubscribe = await getTransport()
      .subscribe<PreviewInstallEvent>("app://preview-tool-install", (event) => {
        if (event.task_id === taskId && event.payload)
          patch({ log: event.payload })
      })
      .catch(() => null)
    try {
      get().setProgram(id, await installPreviewTool(taskId, id, update))
      get().setUpdateCheck(id, undefined)
      patch({ running: false, log: null })
      // 启动栏不列没装程序的 Agent：装好后重读，马上能启动。
      const profiles = useAgentProfilesStore.getState()
      if (profiles.byDevice[0]) void profiles.reload(0)
    } catch (cause) {
      patch({ running: false, error: toErrorMessage(cause) })
    } finally {
      unsubscribe?.()
    }
  },
}))

/** 程序已装且能跑。 */
export function programReady(entry: ProgramEntry | undefined): boolean {
  return (
    !!entry && !("error" in entry) && entry.installed && !entry.runtimeError
  )
}
