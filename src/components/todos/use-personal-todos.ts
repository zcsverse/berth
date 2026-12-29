"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { create } from "zustand"
import { PERSONAL_TODOS_TOPIC, useDataReload } from "@/lib/data-watch"
import {
  listPersonalTodos,
  subscribePersonalTodosChanged,
  type PersonalTodoList,
} from "@/lib/todos/personal-todos"
import {
  hasTextLibrary,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
} from "@/lib/transport"
import { closeAllTodoTabs } from "./todo-workspace-tabs"

/** 把待办拖到日历某天时用的数据类型，值是待办 id。 */
export const TODO_DRAG_TYPE = "application/x-berth-todo"

/** 日历里选中的那天：中间的日历和左侧列表共用；null 就是今天。 */
export const useTodoCalendarDay = create<{ day: string | null }>(() => ({
  day: null,
}))

/** 待办侧栏的搜索词；null 是没在搜索。 */
export const useTodoSearch = create<{ query: string | null }>(() => ({
  query: null,
}))

/** 全部待办，别处改了自动更新；`surfaceActive` 为 false 时不取。 */
export function usePersonalTodos(surfaceActive: boolean) {
  const [data, setData] = useState<PersonalTodoList | null>(null)
  const [error, setError] = useState<string | null>(null)

  const requestSeq = useRef(0)
  const generationRef = useRef<number | undefined>(undefined)
  const mountedRef = useRef(true)
  const surfaceActiveRef = useRef(surfaceActive)
  const inFlightRef = useRef(false)
  const dirtyRef = useRef(false)
  const scheduledRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    surfaceActiveRef.current = surfaceActive
  }, [surfaceActive])

  const flushLoad = useCallback(async () => {
    scheduledRef.current = false
    if (
      !mountedRef.current ||
      !surfaceActiveRef.current ||
      inFlightRef.current
    ) {
      return
    }
    inFlightRef.current = true
    try {
      do {
        dirtyRef.current = false
        const seq = ++requestSeq.current
        try {
          const list = await listPersonalTodos({ view: "all" })
          if (!mountedRef.current || seq !== requestSeq.current) continue
          if (
            generationRef.current !== undefined &&
            generationRef.current !== list.generation
          ) {
            closeAllTodoTabs()
          }
          generationRef.current = list.generation
          setData(list)
          setError(null)
        } catch (cause) {
          if (!mountedRef.current || seq !== requestSeq.current) continue
          setError(String((cause as Error)?.message ?? cause))
        }
      } while (
        mountedRef.current &&
        surfaceActiveRef.current &&
        dirtyRef.current
      )
    } finally {
      inFlightRef.current = false
    }
  }, [])

  // 微任务合并 + in-flight 去重：同一批次多次刷新合并为 1 次，在途期间仅标脏并在结束后补拉 1 次
  const load = useCallback(() => {
    if (inFlightRef.current) {
      dirtyRef.current = true
      return
    }
    if (scheduledRef.current) return
    scheduledRef.current = true
    queueMicrotask(() => {
      void flushLoad()
    })
  }, [flushLoad])

  useEffect(() => {
    if (!surfaceActive) return
    const subs = [
      subscribeHubSyncChanges((header) => {
        if (header.kind === "todo") void load()
      }),
      subscribeHubSyncCatalogSynced(() => {
        void load()
      }),
      subscribeHubSyncStatus((status) => {
        if (
          !hasTextLibrary(status) ||
          (generationRef.current != null &&
            generationRef.current !== status.sessionGeneration)
        ) {
          closeAllTodoTabs()
          setData(null)
        }
        void load()
      }),
      subscribePersonalTodosChanged(() => {
        void load()
      }),
    ]
    let mounted = true
    void Promise.allSettled(
      subs.filter((s): s is Promise<() => void> => typeof s !== "function")
    ).then(() => {
      if (mounted) void load()
    })
    return () => {
      mounted = false
      for (const sub of subs) {
        if (typeof sub === "function") {
          sub()
        } else {
          void sub.then((stop) => stop()).catch(() => {})
        }
      }
    }
  }, [load, surfaceActive])

  // Agent 经 MCP 或调度器回写后推送刷新
  useDataReload(PERSONAL_TODOS_TOPIC, load, surfaceActive)

  return { data, error }
}
