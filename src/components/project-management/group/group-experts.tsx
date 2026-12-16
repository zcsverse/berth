"use client"

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { Plus } from "lucide-react"
import { create } from "zustand"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  listExpertConfigs,
  listExpertRuntimes,
  type ExpertConfig,
  type ExpertRuntimeEntry,
} from "@/lib/agent/berth-group"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import { ExpertCreateForm } from "./expert-editor"
import { openExpertTab } from "./thread-workspace-tabs"

/**
 * 专家在本空间的配置（用哪个 Agent / 服务商 / 模型）：权威来源是后端 `group.experts`（`groups/experts.json`），
 * 这里只缓存最近一次读到的；专家页保存后调 `reload` 失效。
 */
export const useExpertConfigs = create<{
  byFolder: Record<number, Record<string, ExpertConfig | null>>
  reload: (folderId: number) => Promise<void>
}>((set) => ({
  byFolder: {},
  reload: async (folderId) => {
    const response = await listExpertConfigs(folderId)
    if (response.ok)
      set((state) => ({
        byFolder: {
          ...state.byFolder,
          [folderId]: Object.fromEntries(
            response.result.experts.map((entry) => [entry.id, entry.config])
          ),
        },
      }))
  },
}))

/** 读一次本空间的专家配置：专家 id → 配置（未配置为 null）。 */
export function useExpertConfigList(folderId: number) {
  const configs = useExpertConfigs((state) => state.byFolder[folderId])
  useEffect(() => {
    void useExpertConfigs.getState().reload(folderId)
  }, [folderId])
  return configs ?? {}
}

/**
 * 全局 + 分项目三层合并专家运行配置缓存（权威来源为后端 `expert.runtimeList`）。
 * 任意全局默认 / 本机覆盖 / 项目覆盖保存或清除后调 `reload` 失效。
 */
export const useExpertRuntimeStore = create<{
  globalEntries: ExpertRuntimeEntry[]
  globalLoaded: boolean
  byFolder: Record<number, ExpertRuntimeEntry[]>
  reloadGlobal: () => Promise<void>
  reloadFolder: (folderId: number) => Promise<void>
  reloadAll: () => Promise<void>
}>((set, get) => ({
  globalEntries: [],
  globalLoaded: false,
  byFolder: {},
  reloadGlobal: async () => {
    const response = await listExpertRuntimes()
    if (response.ok) {
      set({ globalEntries: response.result.experts, globalLoaded: true })
    }
  },
  reloadFolder: async (folderId) => {
    const response = await listExpertRuntimes(folderId)
    if (response.ok) {
      set((state) => ({
        byFolder: {
          ...state.byFolder,
          [folderId]: response.result.experts,
        },
      }))
    }
  },
  reloadAll: async () => {
    const folderIds = Object.keys(get().byFolder).map(Number)
    await Promise.all([
      get().reloadGlobal(),
      ...folderIds.map((id) => get().reloadFolder(id)),
    ])
  },
}))

registerBackendScopedStoreReset(() => {
  useExpertConfigs.setState({ byFolder: {} })
  useExpertRuntimeStore.setState({
    globalEntries: [],
    globalLoaded: false,
    byFolder: {},
  })
})

const EMPTY_RUNTIMES: ExpertRuntimeEntry[] = []

/** 读取全局合并后的专家运行配置列表（本机覆盖 > 全局默认）。 */
export function useGlobalExpertRuntimes() {
  const entries = useExpertRuntimeStore((state) => state.globalEntries)
  const loaded = useExpertRuntimeStore((state) => state.globalLoaded)
  useEffect(() => {
    void useExpertRuntimeStore.getState().reloadGlobal()
  }, [])
  return {
    entries,
    loaded,
    reload: useExpertRuntimeStore.getState().reloadGlobal,
  }
}

/** 读取指定作用域（项目或全局）的专家运行配置列表。 */
export function useExpertRuntimes(folderId?: number | null) {
  const entries = useExpertRuntimeStore((state) =>
    folderId != null
      ? (state.byFolder[folderId] ?? EMPTY_RUNTIMES)
      : state.globalEntries
  )
  useEffect(() => {
    if (folderId != null) {
      void useExpertRuntimeStore.getState().reloadFolder(folderId)
    } else {
      void useExpertRuntimeStore.getState().reloadGlobal()
    }
  }, [folderId])
  return entries
}

/** 侧栏专家页顶栏「＋」：新建专家，建好后在中间工作区打开编辑器 Tab。 */
export function ExpertNewButton() {
  const t = useTranslations("BerthTasks.group.members")
  const [creating, setCreating] = useState(false)
  return (
    <Popover open={creating} onOpenChange={setCreating}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-expert-new
          aria-label={t("newExpert")}
          title={t("newExpert")}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Plus aria-hidden="true" className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-2">
        <ExpertCreateForm
          onCreated={(id) => {
            setCreating(false)
            openExpertEditor(id)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

/** 在中间工作区打开专家编辑 Tab（无项目依赖）。 */
export function openExpertEditor(id: string, title?: string | null) {
  openExpertTab(id, title)
}
