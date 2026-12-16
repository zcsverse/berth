import { useEffect, useRef } from "react"
import { subscribe } from "@/lib/platform"

/**
 * 后端 `data_watch` 的推送：任务 / 群组（空间目录，主题 `space:<folderId>`）、插件存储（`plugin:<id>`）
 * 有写入时发出，GUI、CLI、Agent 谁写的都一样。目录在第一次读它时由后端登记，所以先读再等推送。
 */
const DATA_CHANGED_EVENT = "data://changed"

const listeners = new Map<string, Set<() => void>>()
let unlisten: Promise<() => void> | null = null

export const spaceTopic = (folderId: number) => `space:${folderId}`
export const pluginTopic = (plugin: string) => `plugin:${plugin}`
export const PERSONAL_TODOS_TOPIC = "personal:todos"
export const GLOBAL_THREADS_TOPIC = "global:threads"

/** 订阅一个主题；全部订阅共用一个事件监听，最后一个退订时摘掉。 */
export function onDataChanged(topic: string, listener: () => void) {
  let set = listeners.get(topic)
  if (!set) listeners.set(topic, (set = new Set()))
  set.add(listener)
  if (!unlisten) {
    const sub = subscribe<{ topics: string[] }>(
      DATA_CHANGED_EVENT,
      (change) => {
        for (const name of change.topics) {
          listeners.get(name)?.forEach((notify) => notify())
        }
      }
    ).catch(() => {
      if (unlisten === sub) unlisten = null
      return () => {}
    })
    unlisten = sub
  }
  return () => {
    set.delete(listener)
    if (set.size === 0) listeners.delete(topic)
    if (listeners.size === 0 && unlisten) {
      const pending = unlisten
      unlisten = null
      void pending.then((stop) => stop()).catch(() => {})
    }
  }
}

/**
 * 数据变了就重读：收到 `topic` 的推送，或切回窗口时（窗口藏着时推送不读）。`enabled` 为假时不订阅，
 * 由假变真时补读一次（停用期间的推送没读）。首次读取由调用方自己做。
 */
export function useDataReload(
  topic: string,
  reload: () => unknown,
  enabled = true
) {
  const wasEnabled = useRef(enabled)
  useEffect(() => {
    if (!enabled) {
      wasEnabled.current = false
      return
    }
    const run = () => {
      if (document.visibilityState === "visible") void reload()
    }
    if (!wasEnabled.current) {
      wasEnabled.current = true
      run()
    }
    const stop = onDataChanged(topic, run)
    document.addEventListener("visibilitychange", run)
    return () => {
      stop()
      document.removeEventListener("visibilitychange", run)
    }
  }, [topic, reload, enabled])
}
