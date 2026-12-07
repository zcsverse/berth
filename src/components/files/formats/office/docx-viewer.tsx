"use client"

import { forwardRef, lazy, Suspense } from "react"
import { Loader2 } from "lucide-react"
import type {
  DocxEditorInnerHandle,
  DocxEditorSelection,
} from "./docx-editor-inner"

const LazyDocxEditorInner = lazy(() => import("./docx-editor-inner"))

export type DocxViewerHandle = DocxEditorInnerHandle
export type { DocxEditorSelection }

export interface DocxViewerProps {
  bytes: Uint8Array | null
  renderKey: number
  title: string
  zoom: number
  onDirtyChange: (dirty: boolean) => void
  onRequestSave: () => void
  onSelectionChange: (selection: DocxEditorSelection | null) => void
}

/**
 * Word (`.docx`) 原生 OOXML 编辑器外壳：
 * 仅在打开 `.docx` 时按需懒加载 `@docx-editor.dev/react`，绝不进入首屏包。
 */
export const DocxViewer = forwardRef<DocxViewerHandle, DocxViewerProps>(
  function DocxViewer(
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
    if (!bytes) {
      return (
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      )
    }

    return (
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        }
      >
        <LazyDocxEditorInner
          ref={ref}
          bytes={bytes}
          renderKey={renderKey}
          title={title}
          zoom={zoom}
          onDirtyChange={onDirtyChange}
          onRequestSave={onRequestSave}
          onSelectionChange={onSelectionChange}
        />
      </Suspense>
    )
  }
)
