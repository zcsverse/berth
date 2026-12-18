"use client"

import { useEffect, useId, useState } from "react"
import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  filterSharedNoteSummaries,
  listKnowledgeFolders,
  type SharedNoteMeta,
} from "@/lib/hub-knowledge"
import { hubSyncList } from "@/lib/transport"
import {
  BrowserPageChangedError,
  captureBrowserTabToSource,
  type CaptureWebSourceRequest,
  type CaptureWebSourceResult,
  type ConflictPolicy,
} from "./browser-source-capture"

export interface BrowserSaveSourceDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  tabId: string
  pageTitle?: string
  pageUrl: string
  getCurrentUrl?: () => string | null | undefined
}

/** 浏览器「保存到来源」极简弹窗：选择目录与本地附件开关，全程 0 模型调用。 */
export function BrowserSaveSourceDialog({
  open,
  onOpenChange,
  tabId,
  pageTitle,
  pageUrl,
  getCurrentUrl,
}: BrowserSaveSourceDialogProps) {
  const t = useTranslations("Browser")
  const folderInputId = useId()
  const folderListId = useId()
  const downloadImagesId = useId()
  const archiveOriginalId = useId()

  const [folder, setFolder] = useState("")
  const [folderOptions, setFolderOptions] = useState<string[]>([])
  const [downloadImages, setDownloadImages] = useState(true)
  const [archiveOriginal, setArchiveOriginal] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<CaptureWebSourceResult | null>(null)
  const [preparedRequest, setPreparedRequest] =
    useState<CaptureWebSourceRequest | null>(null)

  // 打开时按需拉取已有知识库目录建议，并重置上次结果态
  useEffect(() => {
    if (!open) return
    setError(null)
    setResult(null)
    setPreparedRequest(null)
    let cancelled = false
    void hubSyncList<SharedNoteMeta>("knowledge")
      .then((headers) => {
        if (cancelled) return
        const notes = filterSharedNoteSummaries(headers)
        setFolderOptions(listKnowledgeFolders(notes))
      })
      .catch(() => {
        if (!cancelled) setFolderOptions([])
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const runCapture = async (retry?: {
    onConflict: ConflictPolicy
    noteId?: string
    baseRev?: number
  }) => {
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      const outcome = await captureBrowserTabToSource({
        tabId,
        folder,
        downloadImages,
        archiveOriginal,
        getCurrentUrl,
        ...(retry && preparedRequest
          ? {
              preparedRequest,
              onConflict: retry.onConflict,
              noteId: retry.noteId,
              baseRev: retry.baseRev,
            }
          : {}),
      })
      setPreparedRequest(outcome.request)
      const nextResult = outcome.result
      if (nextResult.status === "saved" && nextResult.warnings.length === 0) {
        onOpenChange(false)
        return
      }
      setResult(nextResult)
    } catch (err) {
      if (err instanceof BrowserPageChangedError) {
        setError(t("saveSourcePageChanged"))
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setSaving(false)
    }
  }

  const isConflict = result?.status === "conflict"
  const isUnchanged = result?.status === "unchanged"
  const hasWarningsOrPartial =
    result !== null &&
    !isConflict &&
    !isUnchanged &&
    (result.status === "partial" ||
      result.warnings.length > 0 ||
      result.failedImages.length > 0)

  const canUpdateExisting =
    isConflict &&
    Boolean(result?.existingSourceId) &&
    typeof result?.existingRev === "number" &&
    result.existingRev > 0

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next)
      }}
    >
      <DialogContent className="max-w-md gap-4 rounded-2xl p-5">
        <DialogHeader>
          <DialogTitle className="text-sm font-medium">
            {t("saveSourceTitle")}
          </DialogTitle>
          {(pageTitle || pageUrl) && (
            <div className="truncate text-xs text-muted-foreground">
              {pageTitle || pageUrl}
            </div>
          )}
        </DialogHeader>

        {!result && (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              void runCapture()
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor={folderInputId} className="text-xs">
                {t("saveSourceFolder")}
              </Label>
              <Input
                id={folderInputId}
                list={folderListId}
                value={folder}
                disabled={saving}
                placeholder={t("saveSourceFolderPlaceholder")}
                onChange={(event) => setFolder(event.target.value)}
                className="h-8 text-xs"
              />
              {folderOptions.length > 0 && (
                <datalist id={folderListId}>
                  {folderOptions.map((option) => (
                    <option key={option} value={option} />
                  ))}
                </datalist>
              )}
            </div>

            <div className="grid gap-2.5">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor={downloadImagesId} className="text-xs">
                  {t("saveSourceDownloadImages")}
                </Label>
                <Switch
                  id={downloadImagesId}
                  checked={downloadImages}
                  disabled={saving}
                  onCheckedChange={setDownloadImages}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor={archiveOriginalId} className="text-xs">
                  {t("saveSourceArchiveOriginal")}
                </Label>
                <Switch
                  id={archiveOriginalId}
                  checked={archiveOriginal}
                  disabled={saving}
                  onCheckedChange={setArchiveOriginal}
                />
              </div>
            </div>

            {error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 break-words">{error}</span>
              </div>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => onOpenChange(false)}
              >
                {t("saveSourceCancel")}
              </Button>
              <Button type="submit" size="sm" disabled={saving}>
                {saving && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                {t("saveSourceSubmit")}
              </Button>
            </DialogFooter>
          </form>
        )}

        {isConflict && result && (
          <div className="grid gap-4">
            <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-xs text-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-500" />
              <div className="min-w-0 space-y-1">
                <div className="font-medium">{t("saveSourceConflict")}</div>
                {result.existingSourceId && (
                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                    {result.existingSourceId}
                    {typeof result.existingRev === "number"
                      ? ` · v${result.existingRev}`
                      : ""}
                  </div>
                )}
              </div>
            </div>

            {error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 break-words">{error}</span>
              </div>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => onOpenChange(false)}
              >
                {t("saveSourceCancel")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={saving}
                onClick={() => void runCapture({ onConflict: "save_as_new" })}
              >
                {saving && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                {t("saveSourceSaveAsNew")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={saving || !canUpdateExisting}
                onClick={() =>
                  void runCapture({
                    onConflict: "update",
                    noteId: result.existingSourceId,
                    baseRev: result.existingRev,
                  })
                }
              >
                {saving && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                {t("saveSourceUpdateExisting")}
              </Button>
            </DialogFooter>
          </div>
        )}

        {isUnchanged && (
          <div className="grid gap-4">
            <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-xs text-foreground">
              <CheckCircle2 className="size-4 shrink-0 text-muted-foreground" />
              <span>{t("saveSourceUnchanged")}</span>
            </div>
            <DialogFooter>
              <Button
                type="button"
                size="sm"
                onClick={() => onOpenChange(false)}
              >
                {t("saveSourceClose")}
              </Button>
            </DialogFooter>
          </div>
        )}

        {hasWarningsOrPartial && result && (
          <div className="grid gap-3">
            <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-500" />
              <div className="min-w-0 space-y-1">
                <div className="font-medium">{t("saveSourcePartial")}</div>
                {result.imagesTotal > 0 && (
                  <div className="text-muted-foreground">
                    {t("saveSourceImagesSummary", {
                      succeeded: result.imagesSucceeded,
                      total: result.imagesTotal,
                    })}
                  </div>
                )}
              </div>
            </div>

            {result.warnings.length > 0 && (
              <ul className="max-h-28 space-y-1 overflow-y-auto rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                {result.warnings.map((warning, idx) => (
                  <li key={`${idx}-${warning}`} className="break-words">
                    {warning}
                  </li>
                ))}
              </ul>
            )}

            {result.failedImages.length > 0 && (
              <ul className="max-h-32 space-y-1 overflow-y-auto rounded-md border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
                {result.failedImages.map((item, idx) => (
                  <li key={`${idx}-${item.src}`} className="break-all">
                    <span className="font-mono text-foreground">
                      {item.src}
                    </span>
                    <span> — {item.reason}</span>
                  </li>
                ))}
              </ul>
            )}

            <DialogFooter>
              <Button
                type="button"
                size="sm"
                onClick={() => onOpenChange(false)}
              >
                {t("saveSourceClose")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
