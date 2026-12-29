"use client"

import { useEffect } from "react"
import { create } from "zustand"
import {
  listExpertRuntimes,
  type ExpertRuntimeConfig,
  type ExpertRuntimeEntry,
} from "@/lib/agent/berth-group"
import { EXPERTS_TOPIC, useDataReload } from "@/lib/data-watch"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"

/**
 * 专家运行配置缓存（权威来源为后端 `expert.runtimeList`：本机覆盖 > 全局默认 > 这台设备的默认 Agent）；保存或清除后调 `reloadGlobal` 失效。
 */
export const useExpertRuntimeStore = create<{
  globalEntries: ExpertRuntimeEntry[]
  /** 这台设备的默认 Agent；还没读到为 null。 */
  defaultConfig: ExpertRuntimeConfig | null
  globalLoaded: boolean
  reloadGlobal: () => Promise<void>
}>((set) => ({
  globalEntries: [],
  defaultConfig: null,
  globalLoaded: false,
  reloadGlobal: async () => {
    const response = await listExpertRuntimes()
    if (response.ok) {
      set({
        globalEntries: response.result.experts,
        defaultConfig: response.result.default ?? null,
        globalLoaded: true,
      })
    }
  },
}))

registerBackendScopedStoreReset(() =>
  useExpertRuntimeStore.setState({
    globalEntries: [],
    defaultConfig: null,
    globalLoaded: false,
  })
)

/** 读取全局合并后的专家运行配置列表（本机覆盖 > 全局默认）。 */
export function useGlobalExpertRuntimes() {
  const entries = useExpertRuntimeStore((state) => state.globalEntries)
  const loaded = useExpertRuntimeStore((state) => state.globalLoaded)
  useEffect(() => {
    void useExpertRuntimeStore.getState().reloadGlobal()
  }, [])
  // 从 Hub 新增、删掉了专家。
  useDataReload(EXPERTS_TOPIC, useExpertRuntimeStore.getState().reloadGlobal)
  return {
    entries,
    loaded,
    reload: useExpertRuntimeStore.getState().reloadGlobal,
  }
}
