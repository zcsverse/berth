"use client"

import { useLocale, useTranslations } from "next-intl"
import { Loader2, Puzzle, Redo2, RefreshCw, Save, Undo2 } from "lucide-react"
import type { OfficeActionInfo, OfficeFormat } from "@/lib/api"
import {
  FILE_TOOLBAR_BUTTON,
  FileTabButton,
  FileViewerToolbar,
  ZoomControls,
} from "@/components/files/file-viewer-runtime"
import { cn } from "@/lib/utils"
import { resolveLocalizedActionLabel } from "./office-utils"

export interface OfficeToolbarProps {
  format: OfficeFormat
  // 缩放（docx）
  zoom?: number
  minZoom?: number
  maxZoom?: number
  onZoomIn?: () => void
  onZoomOut?: () => void
  onZoomReset?: () => void
  // XLSX Sheet 切换
  sheets?: string[]
  activeSheet?: string | null
  onSelectSheet?: (name: string) => void
  // 撤销 / 重做（XLSX）/ 保存（DOCX / PPTX / XLSX）
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  isDirty: boolean
  saving: boolean
  onSave: () => void
  onRefresh: () => void
  // 插件动作（org.berth.office.actions）
  actions: OfficeActionInfo[]
  runningActionKey: string | null
  onRunAction: (action: OfficeActionInfo) => void
}

/** Office 文档工作台统一工具栏（挂载至 FileViewerToolbar 与 FileTabButton 槽位）。 */
export function OfficeToolbar({
  format,
  zoom = 100,
  minZoom = 50,
  maxZoom = 200,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  sheets,
  activeSheet,
  onSelectSheet,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  isDirty,
  saving,
  onSave,
  onRefresh,
  actions,
  runningActionKey,
  onRunAction,
}: OfficeToolbarProps) {
  const t = useTranslations("Office")
  const locale = useLocale()
  const showSaveButton = isDirty || saving
  const hasToolbarContent =
    (format === "docx" && Boolean(onZoomIn && onZoomOut)) ||
    (format === "xlsx" &&
      ((sheets && sheets.length > 0) || canUndo || canRedo)) ||
    showSaveButton ||
    actions.length > 0

  return (
    <>
      <FileTabButton
        icon={RefreshCw}
        label={t("toolbar.refresh")}
        onClick={onRefresh}
      />
      {hasToolbarContent && (
        <FileViewerToolbar>
          <div className="flex h-full w-full items-center gap-1.5 overflow-x-auto px-2.5">
            {/* 左侧：格式导航与缩放控件 */}
            {format === "docx" && onZoomIn && onZoomOut && (
              <div className="flex shrink-0 items-center gap-0.5">
                <ZoomControls
                  value={zoom}
                  min={minZoom}
                  max={maxZoom}
                  onZoomIn={onZoomIn}
                  onZoomOut={onZoomOut}
                  onReset={onZoomReset}
                  zoomInLabel={t("toolbar.zoomIn")}
                  zoomOutLabel={t("toolbar.zoomOut")}
                  resetLabel={t("toolbar.zoomReset")}
                />
              </div>
            )}

            {format === "xlsx" && sheets && sheets.length > 0 && (
              <div
                className="flex shrink-0 items-center gap-1"
                role="tablist"
                aria-label={t("toolbar.sheets")}
              >
                {sheets.map((name) => {
                  const isActive = name === activeSheet
                  return (
                    <button
                      key={name}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => onSelectSheet?.(name)}
                      className={cn(
                        "rounded px-2 py-1 text-xs transition-colors",
                        isActive
                          ? "bg-primary/12 font-medium text-primary"
                          : "text-muted-foreground hover:bg-primary/8 hover:text-foreground"
                      )}
                    >
                      {name}
                    </button>
                  )
                })}
              </div>
            )}

            {/* 右侧弹性区：撤销/重做（XLSX）、保存（DOCX/PPTX/XLSX）、插件动作 */}
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {format === "xlsx" && (canUndo || canRedo) && (
                <>
                  <button
                    type="button"
                    disabled={!canUndo || saving}
                    onClick={onUndo}
                    className={FILE_TOOLBAR_BUTTON}
                    aria-label={t("toolbar.undo")}
                    title={t("toolbar.undo")}
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={!canRedo || saving}
                    onClick={onRedo}
                    className={FILE_TOOLBAR_BUTTON}
                    aria-label={t("toolbar.redo")}
                    title={t("toolbar.redo")}
                  >
                    <Redo2 className="h-3.5 w-3.5" />
                  </button>
                </>
              )}

              {showSaveButton && (
                <button
                  type="button"
                  disabled={saving}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={onSave}
                  className="inline-flex h-7 items-center gap-1 rounded bg-primary px-2 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                  aria-label={t("toolbar.save")}
                  title={t("toolbar.save")}
                >
                  {saving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  <span>{t("toolbar.save")}</span>
                </button>
              )}

              {actions.length > 0 && (
                <>
                  <div className="mx-1 h-4 w-px shrink-0 bg-border" />
                  {actions.map((action) => {
                    const key = `${action.toolId}:${action.id}`
                    const running = runningActionKey === key
                    const label = resolveLocalizedActionLabel(
                      action.label,
                      locale
                    )
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={running || runningActionKey !== null}
                        onClick={() => onRunAction(action)}
                        className="inline-flex h-7 items-center gap-1 rounded border border-border bg-card px-2 text-xs text-foreground transition-colors hover:bg-primary/8 disabled:opacity-50"
                        title={label}
                      >
                        {running ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Puzzle className="h-3.5 w-3.5 text-muted-foreground" />
                        )}
                        <span>{label}</span>
                      </button>
                    )
                  })}
                </>
              )}
            </div>
          </div>
        </FileViewerToolbar>
      )}
    </>
  )
}
