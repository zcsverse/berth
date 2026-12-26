"use client"

import { useEffect } from "react"
import {
  completeContentQuery,
  CONTENT_QUERY_EVENT,
  reportWorkspacePageActive,
  type ContentQuery,
} from "@/lib/api"
import { inspectUi, watchUi } from "@/lib/diagnostics/ui-inspect"
import { listReadingArea } from "@/lib/files/reading-area"
import { isDesktop, subscribe } from "@/lib/platform"
import { randomUUID } from "@/lib/utils"

// 本机窗口和远程页面各自一个编号。
const CLIENT_ID = randomUUID()
const ACTIVE_REPORT_INTERVAL_MS = 2_000

/** 终端 Agent 来查内容或检查界面时现场作答；页面不主动上报任何内容。 */
export function ReadingAreaResponder() {
  useEffect(() => {
    if (!isDesktop()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void subscribe<ContentQuery>(CONTENT_QUERY_EVENT, (query) => {
      if (query.clientId !== null && query.clientId !== CLIENT_ID) return
      let answer: unknown
      try {
        answer = query.what === "ui" ? inspectUi() : listReadingArea()
      } catch (error) {
        // 不回话的话，宿主只会以为没有窗口开着。
        answer = { error: String(error) }
      }
      void completeContentQuery(query.requestId, answer).catch(() => {})
    }).then((stop) => {
      if (disposed) stop()
      else unlisten = stop
    })

    // 只认真实的键鼠操作：没人用的窗口即使一直有焦点，也不代表用户在看它。
    let reportedAt = -Infinity
    const report = () => {
      const now = performance.now()
      if (now - reportedAt < ACTIVE_REPORT_INTERVAL_MS) return
      reportedAt = now
      void reportWorkspacePageActive(CLIENT_ID).catch(() => {})
    }
    const onInput = (event: Event) => {
      if (event.isTrusted) report()
    }
    // 点进网页或内嵌页面后，键鼠事件不再经过本页，只能从焦点移进去看出来。
    const onBlur = () => {
      const tag = document.activeElement?.tagName
      if (tag === "WEBVIEW" || tag === "IFRAME") report()
    }
    window.addEventListener("pointerdown", onInput, true)
    window.addEventListener("keydown", onInput, true)
    window.addEventListener("blur", onBlur)
    const stopWatching = watchUi()
    return () => {
      disposed = true
      stopWatching()
      unlisten?.()
      window.removeEventListener("pointerdown", onInput, true)
      window.removeEventListener("keydown", onInput, true)
      window.removeEventListener("blur", onBlur)
    }
  }, [])
  return null
}
