"use client"

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react"
import { useLocale } from "next-intl"
import { useTheme } from "next-themes"
import pptxZhCN from "@pptx-editor.dev/i18n/zh-CN"
import { PptxEditor, type PptxEditorRef } from "@pptx-editor.dev/react"
import type {
  EditorSnapshot,
  PptxEditorInstance,
  ShapeSummary,
} from "@pptx-editor.dev/core/editor"
import { ensureOfficeEditorStylesheet } from "./office-utils"

export interface PptxEditorSelection {
  path: string
  excerpt: string
}

export interface PptxEditorInnerHandle {
  /** 将当前演示文稿序列化为完整 `.pptx` 二进制字节。 */
  save(): Uint8Array | null
  /** 标记当前 revision 已落盘，重置脏状态基线。 */
  markSaved(): void
}

export interface PptxEditorInnerProps {
  bytes: Uint8Array
  renderKey: number
  onDirtyChange: (dirty: boolean) => void
  onSelectionChange: (selection: PptxEditorSelection | null) => void
}

function findShapeName(
  shapes: readonly ShapeSummary[] | undefined,
  nodeId: string
): string | null {
  if (!shapes) return null
  for (const shape of shapes) {
    if (shape.nodeId === nodeId) {
      return shape.name || null
    }
    if (shape.children) {
      const nested = findShapeName(shape.children, nodeId)
      if (nested) return nested
    }
  }
  return null
}

/** 从 `@pptx-editor.dev/core` 快照中提取当前选中元素路径与摘要（用于 pointer 引用给 Agent）。 */
function extractPptxSelection(
  snapshot: EditorSnapshot
): PptxEditorSelection | null {
  const slideNum = snapshot.currentSlide + 1
  const sel = snapshot.selection
  if (!sel || sel.kind === "none") return null

  if (sel.kind === "shapes") {
    const firstId = sel.nodeIds[0]
    if (!firstId) return null
    const name = findShapeName(snapshot.shapes, firstId)
    const path = `/slide[${slideNum}]/shape[@id=${firstId}]`
    return {
      path,
      excerpt: name ? `Slide ${slideNum}: ${name}` : path,
    }
  }

  if (sel.kind === "text") {
    const path = `/slide[${slideNum}]/shape[@id=${sel.nodeId}]`
    const domSelectedText =
      typeof window !== "undefined"
        ? (window.getSelection()?.toString().trim() ?? "")
        : ""
    const name = findShapeName(snapshot.shapes, sel.nodeId)
    return {
      path,
      excerpt: domSelectedText || (name ? `Slide ${slideNum}: ${name}` : path),
    }
  }

  if (sel.kind === "cells") {
    const path = `/slide[${slideNum}]/shape[@id=${sel.nodeId}]`
    const name = findShapeName(snapshot.shapes, sel.nodeId)
    return {
      path,
      excerpt: name ? `Slide ${slideNum}: ${name}` : path,
    }
  }

  return null
}

/**
 * 原生 OOXML PowerPoint 编辑器内部封装（仅由 `pptx-viewer.tsx` 按需动态加载，绝不进入首屏包）。
 */
const PptxEditorInner = forwardRef<PptxEditorInnerHandle, PptxEditorInnerProps>(
  function PptxEditorInner(
    { bytes, renderKey, onDirtyChange, onSelectionChange },
    ref
  ) {
    const locale = useLocale()
    const { resolvedTheme } = useTheme()
    const editorRef = useRef<PptxEditorRef | null>(null)
    const [initialBytes] = useState<Uint8Array>(() => new Uint8Array(bytes))
    const loadedRenderKeyRef = useRef<number>(renderKey)
    const baselineRevisionRef = useRef<number | null>(null)
    const lastSelectionKeyRef = useRef<string>("")
    const onDirtyChangeRef = useRef(onDirtyChange)
    const onSelectionChangeRef = useRef(onSelectionChange)

    const pptxLocale = useMemo(
      () => (locale.toLowerCase().startsWith("zh") ? pptxZhCN : undefined),
      [locale]
    )

    useEffect(() => {
      ensureOfficeEditorStylesheet("pptx")
    }, [])

    useEffect(() => {
      onDirtyChangeRef.current = onDirtyChange
    }, [onDirtyChange])

    useEffect(() => {
      onSelectionChangeRef.current = onSelectionChange
    }, [onSelectionChange])

    useImperativeHandle(
      ref,
      () => ({
        save: () => {
          if (!editorRef.current) return null
          return editorRef.current.save()
        },
        markSaved: () => {
          const snap = editorRef.current?.snapshot()
          if (snap && snap.status === "ready") {
            baselineRevisionRef.current = snap.revision
          }
          onDirtyChangeRef.current(false)
        },
      }),
      []
    )

    // 外部修改触发 reload（renderKey 递增）时，原位热重载最新二进制 .pptx
    useEffect(() => {
      if (loadedRenderKeyRef.current === renderKey) return
      loadedRenderKeyRef.current = renderKey
      baselineRevisionRef.current = null
      onDirtyChangeRef.current(false)
      void editorRef.current?.load(new Uint8Array(bytes)).then(() => {
        const snap = editorRef.current?.snapshot()
        if (snap && snap.status === "ready") {
          baselineRevisionRef.current = snap.revision
        }
      })
    }, [bytes, renderKey])

    const handleReady = useCallback((editor: PptxEditorInstance) => {
      const snap = editor.snapshot()
      if (snap.status === "ready") {
        baselineRevisionRef.current = snap.revision
        onDirtyChangeRef.current(false)
      }
    }, [])

    const handleChange = useCallback((editor: PptxEditorInstance) => {
      const snap = editor.snapshot()
      if (snap.status === "ready") {
        if (baselineRevisionRef.current === null) {
          baselineRevisionRef.current = snap.revision
          onDirtyChangeRef.current(false)
        } else {
          onDirtyChangeRef.current(
            snap.revision !== baselineRevisionRef.current
          )
        }

        const selection = extractPptxSelection(snap)
        const key = selection
          ? `${selection.path}\u0000${selection.excerpt}`
          : ""
        if (key !== lastSelectionKeyRef.current) {
          lastSelectionKeyRef.current = key
          onSelectionChangeRef.current(selection)
        }
      }
    }, [])

    return (
      <div className="berth-pptx-editor-shell h-full min-h-0 w-full overflow-hidden">
        <PptxEditor
          ref={editorRef}
          document={initialBytes}
          mode="edit"
          toolbar
          menu={false}
          slideRail
          notesPane
          colorMode={resolvedTheme === "dark" ? "dark" : "light"}
          locale={pptxLocale}
          onReady={handleReady}
          onChange={handleChange}
          className="h-full w-full"
        />
      </div>
    )
  }
)

export default PptxEditorInner
