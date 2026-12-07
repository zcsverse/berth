"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import { toErrorMessage } from "@/lib/app-error"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

export interface ExternalConflictDialogProps {
  /** 受控模式（如内置 Office 查看器）：由调用方直接控制显示与"保留本地 / 重新加载"动作。 */
  open?: boolean
  path?: string
  onKeepLocal?: () => void
  onReload?: () => void
}

/**
 * Always-mounted resolver for external disk-vs-buffer conflicts, driven by
 * the workspace store's isolated conflict slice. Also supports controlled mode
 * (`onKeepLocal` + `onReload`) for non-text viewers such as Office documents.
 */
export function ExternalConflictDialog(
  props: ExternalConflictDialogProps = {}
) {
  if (props.onKeepLocal && props.onReload) {
    return (
      <ControlledExternalConflictDialog
        open={Boolean(props.open)}
        path={props.path ?? ""}
        onKeepLocal={props.onKeepLocal}
        onReload={props.onReload}
      />
    )
  }
  return <WorkspaceExternalConflictDialog />
}

function ControlledExternalConflictDialog({
  open,
  path,
  onKeepLocal,
  onReload,
}: {
  open: boolean
  path: string
  onKeepLocal: () => void
  onReload: () => void
}) {
  const t = useTranslations("Folder.fileTreeTab")
  if (!open) return null
  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (nextOpen) return
        onKeepLocal()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("externalConflictDialog.title")}</DialogTitle>
          <DialogDescription>
            {path
              ? t("externalConflictDialog.descriptionWithPath", { path })
              : t("externalConflictDialog.descriptionFallback")}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onKeepLocal}>
            {t("externalConflictDialog.keepLocal")}
          </Button>
          <Button type="button" variant="destructive" onClick={onReload}>
            {t("externalConflictDialog.reload")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function WorkspaceExternalConflictDialog() {
  const t = useTranslations("Folder.fileTreeTab")
  const {
    externalConflict,
    compareExternalConflict,
    reloadExternalConflict,
    saveExternalConflictCopy,
    dismissExternalConflict,
  } = useWorkspaceRuntimeActions({ withExternalConflict: true })
  const [savingCopy, setSavingCopy] = useState(false)

  if (!externalConflict) return null

  const handleSaveCopy = async () => {
    setSavingCopy(true)
    try {
      const savedPath = await saveExternalConflictCopy()
      toast.success(t("toasts.savedAsCopy"), { description: savedPath })
    } catch (error) {
      toast.error(t("toasts.saveCopyFailed"), {
        description: toErrorMessage(error),
      })
    } finally {
      setSavingCopy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return
        dismissExternalConflict()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("externalConflictDialog.title")}</DialogTitle>
          <DialogDescription>
            {t("externalConflictDialog.descriptionWithPath", {
              path: externalConflict.path,
            })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={savingCopy}
            onClick={compareExternalConflict}
          >
            {t("externalConflictDialog.compare")}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={savingCopy}
            onClick={() => {
              void handleSaveCopy()
            }}
          >
            {savingCopy
              ? t("externalConflictDialog.savingCopy")
              : t("externalConflictDialog.saveAsCopy")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={savingCopy}
            onClick={reloadExternalConflict}
          >
            {t("externalConflictDialog.reload")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
