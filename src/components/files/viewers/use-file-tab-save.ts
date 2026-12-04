"use client"

import { useEffect, useRef } from "react"
import type { TextFileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { savePendingFileDraft } from "@/lib/files/file-session-state"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"

const DEFAULT_AUTO_SAVE_DELAY_MS = 2000

/**
 * 文本 buffer 类 tab 的落盘入口：停笔自动保存、窗口失焦 / 隐藏保存、Ctrl+S。
 * 文本编辑器与插件编辑器共用；`isComposing` 为 true（IME 组字中）时暂停自动保存。
 */
export function useFileTabSave(
  tab: TextFileWorkspaceTab,
  {
    active,
    isComposing = false,
    autoSaveDelayMs = DEFAULT_AUTO_SAVE_DELAY_MS,
  }: {
    active: boolean
    isComposing?: boolean
    autoSaveDelayMs?: number
  }
) {
  const { saveFileTab } = useWorkspaceRuntimeActions()
  const scope = tab.id
  const content = tab.content
  const fileSaveState = tab.saveState
  const fileIsDirty = tab.isDirty
  // 保存只看文件可写：切回阅读时未保存的改动照常落盘
  const canEdit = !tab.readonly

  const autoSaveGuardRef = useRef({
    canEdit,
    fileIsDirty,
    fileSaveState,
    path: tab.path,
    content,
    etag: tab.etag,
  })
  useEffect(() => {
    autoSaveGuardRef.current = {
      canEdit,
      fileIsDirty,
      fileSaveState,
      path: tab.path,
      content,
      etag: tab.etag,
    }
  }, [canEdit, fileIsDirty, fileSaveState, tab.path, content, tab.etag])

  useEffect(() => {
    if (!canEdit || !fileIsDirty || fileSaveState !== "idle" || isComposing) {
      return
    }
    const timer = setTimeout(() => {
      const guard = autoSaveGuardRef.current
      if (
        !guard.canEdit ||
        !guard.fileIsDirty ||
        guard.fileSaveState !== "idle"
      ) {
        return
      }
      void saveFileTab(scope)
    }, autoSaveDelayMs)
    return () => clearTimeout(timer)
  }, [
    autoSaveDelayMs,
    canEdit,
    fileIsDirty,
    fileSaveState,
    isComposing,
    scope,
    saveFileTab,
    content,
  ])

  useEffect(() => {
    const saveOnDeactivation = () => {
      const guard = autoSaveGuardRef.current
      if (!guard.canEdit || !guard.fileIsDirty) {
        return
      }
      // 移动端切后台时异步保存可能被系统挂起，先同步存一份带 etag 的会话草稿兜底。
      savePendingFileDraft(guard.path, {
        content: guard.content,
        etag: guard.etag,
      })
      if (guard.fileSaveState === "saving") {
        return
      }
      void saveFileTab(scope)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") saveOnDeactivation()
    }
    window.addEventListener("blur", saveOnDeactivation)
    window.addEventListener("pagehide", saveOnDeactivation)
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      window.removeEventListener("blur", saveOnDeactivation)
      window.removeEventListener("pagehide", saveOnDeactivation)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [scope, saveFileTab])

  // 捕获阶段：先于编辑器自己的 Ctrl+S 处理接住（插件页面里的 Ctrl+S 由桥转发到这里）
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key !== "s") return
      event.preventDefault()
      event.stopPropagation()
      if (canEdit) void saveFileTab(scope)
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [active, scope, canEdit, saveFileTab])
}
