"use client"

import { forwardRef, lazy, Suspense } from "react"
import { Loader2 } from "lucide-react"
import type {
  PptxEditorInnerHandle,
  PptxEditorSelection,
} from "./pptx-editor-inner"

const LazyPptxEditorInner = lazy(() => import("./pptx-editor-inner"))

export type PptxViewerHandle = PptxEditorInnerHandle
export type { PptxEditorSelection }

export interface PptxViewerProps {
  bytes: Uint8Array | null
  renderKey: number
  onDirtyChange: (dirty: boolean) => void
  onSelectionChange: (selection: PptxEditorSelection | null) => void
}

/**
 * PowerPoint (`.pptx`) 原生 OOXML 编辑器外壳：
 * 仅在打开 `.pptx` 时按需懒加载 `@pptx-editor.dev/react`，绝不进入首屏包。
 */
export const PptxViewer = forwardRef<PptxViewerHandle, PptxViewerProps>(
  function PptxViewer(
    { bytes, renderKey, onDirtyChange, onSelectionChange },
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
        <LazyPptxEditorInner
          ref={ref}
          bytes={bytes}
          renderKey={renderKey}
          onDirtyChange={onDirtyChange}
          onSelectionChange={onSelectionChange}
        />
      </Suspense>
    )
  }
)
