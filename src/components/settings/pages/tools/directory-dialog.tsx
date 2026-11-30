"use client"

import { useEffect, useState } from "react"
import { AlertTriangle, FolderOpen, Loader2, RotateCcw } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { openFileDialog } from "@/lib/platform"
import { toolAssets, type ToolAssetSummary } from "@/lib/transport/tool-assets"

export function DirectoryConfigDialog({
  open,
  onOpenChange,
  currentDirectory,
  defaultDirectory,
  isCustomDirectory,
  onUpdated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentDirectory: string
  defaultDirectory: string
  isCustomDirectory: boolean
  onUpdated: (result: {
    directory: string
    defaultDirectory: string
    isCustomDirectory: boolean
    tools: ToolAssetSummary[]
  }) => void
}) {
  const t = useTranslations("ToolsSettings")
  const [pathInput, setPathInput] = useState(currentDirectory)
  const [migrate, setMigrate] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (open) {
      setPathInput(currentDirectory)
      setMigrate(true)
      setError(null)
    }
  }, [currentDirectory, open])

  const browse = async () => {
    const picked = await openFileDialog({
      directory: true,
      multiple: false,
      title: t("dirDialogTitle"),
      defaultPath: pathInput || currentDirectory || undefined,
    })
    if (typeof picked === "string" && picked.trim()) {
      setPathInput(picked)
      setError(null)
    }
  }

  const apply = async (nextDir: string | null) => {
    setSaving(true)
    setError(null)
    try {
      const response = await toolAssets({
        type: "set_directory",
        directory: nextDir,
        migrate,
      })
      if (response.type !== "directory_updated") {
        throw new Error(t("unexpectedResponse"))
      }
      onUpdated({
        directory: response.directory,
        defaultDirectory: response.defaultDirectory,
        isCustomDirectory: response.isCustomDirectory,
        tools: response.tools,
      })
      const desc =
        response.migrated.length > 0 || response.skipped.length > 0
          ? t("dirUpdatedSummary", {
              migrated: response.migrated.length,
              skipped: response.skipped.length,
            })
          : response.directory
      toast.success(t("dirUpdated"), { description: desc })
      onOpenChange(false)
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("dirDialogTitle")}</DialogTitle>
          <DialogDescription>
            {t("dirDialogDescription", {
              defaultDir: defaultDirectory || "~/.berth/tools",
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-1">
          <div className="space-y-2">
            <Label htmlFor="plugin-dir-input" className="text-xs">
              {t("dirPathLabel")}
            </Label>
            <div className="flex gap-2">
              <Input
                id="plugin-dir-input"
                value={pathInput}
                onChange={(event) => setPathInput(event.target.value)}
                placeholder={t("dirPathPlaceholder")}
                className="font-mono text-xs"
                disabled={saving}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void browse()}
                disabled={saving}
              >
                <FolderOpen className="mr-1.5 h-3.5 w-3.5" />
                {t("dirBrowse")}
              </Button>
            </div>
          </div>

          <label className="flex items-start gap-2.5 rounded-md border p-3 text-xs">
            <Checkbox
              checked={migrate}
              onCheckedChange={(checked) => setMigrate(checked === true)}
              disabled={saving}
              className="mt-0.5"
            />
            <span className="space-y-1">
              <span className="block font-medium">{t("dirMigrateLabel")}</span>
              <span className="block text-muted-foreground">
                {t("dirMigrateHint")}
              </span>
            </span>
          </label>

          {error ? (
            <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="break-all">{error}</span>
            </div>
          ) : null}
        </div>

        <DialogFooter className="flex-wrap gap-2 sm:justify-between">
          {isCustomDirectory ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void apply(null)}
              disabled={saving}
            >
              <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
              {t("dirResetDefault")}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={saving}
            >
              {t("cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void apply(pathInput.trim() || null)}
              disabled={saving || !pathInput.trim()}
            >
              {saving ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : null}
              {saving ? t("dirSaving") : t("dirSave")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
