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
import { en as docxEn, zhCN as docxZhCN } from "@docx-editor.dev/i18n"
import {
  DocxEditor,
  LocaleProvider,
  type DocxEditorRef,
  type Editor,
} from "@docx-editor.dev/react"
import { ensureOfficeEditorStylesheet } from "./office-utils"

const FIXED_ZOOM_MODE = { type: "fixed" } as const

export interface DocxEditorSelection {
  path: string
  excerpt: string
}

export interface DocxEditorInnerHandle {
  /** 将当前文档序列化为完整 `.docx` 二进制字节。 */
  save(): Promise<ArrayBuffer | null>
}

export interface DocxEditorInnerProps {
  bytes: Uint8Array
  renderKey: number
  title: string
  zoom: number
  onDirtyChange: (dirty: boolean) => void
  onRequestSave: () => void
  onSelectionChange: (selection: DocxEditorSelection | null) => void
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer
}

/** 从 `@docx-editor.dev/core` Editor 实例提取当前非空文本选区与对应段落路径。 */
function extractEditorSelection(editor: Editor): DocxEditorSelection | null {
  const range = editor.getSelectionRange()
  if (!range) return null
  const { anchor, head } = range
  if (anchor.blockId === head.blockId && anchor.offset === head.offset) {
    return null
  }

  const paragraphs = editor.getParagraphs()
  const anchorIdx = paragraphs.findIndex((p) => p.blockId === anchor.blockId)
  const headIdx = paragraphs.findIndex((p) => p.blockId === head.blockId)

  if (anchorIdx === -1 || headIdx === -1) {
    const single = editor.getParagraphText(anchor.blockId)
    if (!single) return null
    const start = Math.min(anchor.offset, head.offset)
    const end = Math.max(anchor.offset, head.offset)
    const excerpt = single.text.slice(start, end).trim()
    return excerpt ? { path: "/body", excerpt } : null
  }

  let excerpt = ""
  let startIdx = anchorIdx
  if (anchorIdx === headIdx) {
    const start = Math.min(anchor.offset, head.offset)
    const end = Math.max(anchor.offset, head.offset)
    excerpt = paragraphs[anchorIdx].text.slice(start, end)
  } else {
    const forward = anchorIdx < headIdx
    startIdx = forward ? anchorIdx : headIdx
    const endIdx = forward ? headIdx : anchorIdx
    const startOffset = forward ? anchor.offset : head.offset
    const endOffset = forward ? head.offset : anchor.offset
    const parts: string[] = []
    for (let i = startIdx; i <= endIdx; i += 1) {
      const text = paragraphs[i].text
      if (i === startIdx) {
        parts.push(text.slice(startOffset))
      } else if (i === endIdx) {
        parts.push(text.slice(0, endOffset))
      } else {
        parts.push(text)
      }
    }
    excerpt = parts.join("\n")
  }

  const trimmed = excerpt.trim()
  if (!trimmed) return null
  return {
    path: `/body/p[${startIdx + 1}]`,
    excerpt: trimmed,
  }
}

/**
 * 原生 OOXML Word 编辑器内部封装（仅由 `docx-viewer.tsx` 按需动态加载，绝不进入首屏包）。
 */
const DocxEditorInner = forwardRef<DocxEditorInnerHandle, DocxEditorInnerProps>(
  function DocxEditorInner(
    {
      bytes,
      renderKey,
      title,
      zoom,
      onDirtyChange,
      onRequestSave,
      onSelectionChange,
    },
    ref
  ) {
    const locale = useLocale()
    const { resolvedTheme } = useTheme()
    const editorRef = useRef<DocxEditorRef | null>(null)
    const [initialBuffer] = useState<ArrayBuffer>(() => toArrayBuffer(bytes))
    const loadedRenderKeyRef = useRef<number>(renderKey)
    const unsubscribeSelectionRef = useRef<(() => void) | null>(null)
    const onSelectionChangeRef = useRef(onSelectionChange)
    const onDirtyChangeRef = useRef(onDirtyChange)
    const onRequestSaveRef = useRef(onRequestSave)

    const docxTranslations = useMemo(
      () => (locale.toLowerCase().startsWith("zh") ? docxZhCN : docxEn),
      [locale]
    )

    useEffect(() => {
      ensureOfficeEditorStylesheet("docx")
    }, [])

    useEffect(() => {
      onSelectionChangeRef.current = onSelectionChange
    }, [onSelectionChange])

    useEffect(() => {
      onDirtyChangeRef.current = onDirtyChange
    }, [onDirtyChange])

    useEffect(() => {
      onRequestSaveRef.current = onRequestSave
    }, [onRequestSave])

    useImperativeHandle(
      ref,
      () => ({
        save: async () => {
          if (!editorRef.current) return null
          return editorRef.current.save()
        },
      }),
      []
    )

    // 当外部修改触发 reload（renderKey 递增）时，原位热重载最新二进制文档
    useEffect(() => {
      if (loadedRenderKeyRef.current === renderKey) return
      loadedRenderKeyRef.current = renderKey
      editorRef.current?.load(toArrayBuffer(bytes))
    }, [bytes, renderKey])

    // 卸载时清理 selectionChange 订阅
    useEffect(() => {
      return () => {
        unsubscribeSelectionRef.current?.()
        unsubscribeSelectionRef.current = null
      }
    }, [])

    const handleReady = useCallback((editor: Editor) => {
      unsubscribeSelectionRef.current?.()
      unsubscribeSelectionRef.current = null
      let lastSelectionKey = ""
      if (typeof editor.on === "function") {
        const unsub = editor.on("selectionChange", () => {
          const next = extractEditorSelection(editor)
          const key = next ? `${next.path}\u0000${next.excerpt}` : ""
          // 纯打字移动折叠光标时选区恒为空，直接跳过，避免每敲一字都触发父组件重渲染
          if (key === lastSelectionKey) return
          lastSelectionKey = key
          onSelectionChangeRef.current(next)
        })
        if (typeof unsub === "function") {
          unsubscribeSelectionRef.current = unsub
        }
      }
    }, [])

    const handleSave = useCallback(() => {
      onRequestSaveRef.current()
    }, [])

    const handleChange = useCallback((change: { source?: string }) => {
      if (!change.source) {
        onDirtyChangeRef.current(true)
      } else if (change.source === "load" || change.source === "refresh") {
        onDirtyChangeRef.current(false)
      }
    }, [])

    return (
      <div className="berth-docx-editor-shell h-full min-h-0 w-full overflow-hidden">
        <style>{`
          /* 1) 暗色模式下给 Portal 到 body 下的右键/下拉菜单补齐实心暗色变量（避免与 @docx-editor.dev 的 HSL 同名变量冲突变透明） */
          .dark :is(.docx-toolbar__menu, .docx-toolbar__swatch-popup, .docx-context-menu, [data-docx-menu], [data-docx-popover]) {
            --doc-surface: #1f1f1f;
            --doc-card: #2d2d2d;
            --doc-bg: #262626;
            --doc-bg-hover: #3a3a3a;
            --doc-text: #e8e8e8;
            --doc-text-muted: #a0a0a0;
            --doc-border: #3c3c3c;
            background-color: #1f1f1f !important;
            color: #e8e8e8 !important;
            border-color: #3c3c3c !important;
          }
          /* 2) 关闭 Linux WebKitGTK 重绘冻结与暗色纸张 invert(1) 滤镜，保持真实白纸黑字与准确字体颜色 */
          .berth-docx-editor-shell .docx-page {
            contain: none !important;
            background-color: #ffffff !important;
          }
          .berth-docx-editor-shell .docx-editor.dark .docx-page-content,
          .berth-docx-editor-shell .docx-editor.dark .docx-page > .docx-hf > *,
          .berth-docx-editor-shell .docx-editor.dark .docx-page > .docx-hf-behind-layer,
          .berth-docx-editor-shell .docx-editor.dark .docx-page > .docx-notes,
          .berth-docx-editor-shell .docx-editor.dark .docx-page > .docx-drawing-layer,
          .berth-docx-editor-shell .docx-editor.dark .docx-page-content :is(img, svg, canvas, video, [data-highlight], [data-no-color-invert]) {
            filter: none !important;
          }
        `}</style>
        <LocaleProvider i18n={docxTranslations}>
          <DocxEditor
            ref={editorRef}
            document={initialBuffer}
            mode="edit"
            title={title}
            chrome
            menu={false}
            fontNotice={false}
            colorMode={resolvedTheme === "dark" ? "dark" : "light"}
            i18n={docxTranslations}
            locale={locale}
            zoom={zoom !== 100 ? zoom / 100 : undefined}
            zoomMode={zoom === 100 ? "auto" : FIXED_ZOOM_MODE}
            onSave={handleSave}
            onReady={handleReady}
            onChange={handleChange}
            className="h-full w-full"
          />
        </LocaleProvider>
      </div>
    )
  }
)

export default DocxEditorInner
