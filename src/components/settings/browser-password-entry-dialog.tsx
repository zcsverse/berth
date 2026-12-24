"use client"

import { useState } from "react"
import { Eye, EyeOff } from "lucide-react"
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
import { Textarea } from "@/components/ui/textarea"
import {
  browserPasswords,
  type BrowserPasswordEntryEditResult,
  type BrowserPasswordEntryInput,
} from "@/lib/desktop/browser-passwords"

/** 没有 `entryId` 是新增。 */
export type BrowserPasswordDraft = BrowserPasswordEntryInput & {
  entryId?: string
}

type EditFailure = Extract<
  BrowserPasswordEntryEditResult,
  { ok: false }
>["reason"]

/** 新增 / 编辑一条密码。移植自 Orca（stablyai/orca，MIT）的 BrowserPasswordEntryDialog。 */
export function BrowserPasswordEntryDialog({
  initial,
  onDone,
}: {
  initial: BrowserPasswordDraft | null
  onDone: (saved: boolean) => void
}) {
  return (
    <Dialog
      open={initial !== null}
      onOpenChange={(open) => !open && onDone(false)}
    >
      <DialogContent className="sm:max-w-md" aria-describedby={undefined}>
        {initial && <EntryForm initial={initial} onDone={onDone} />}
      </DialogContent>
    </Dialog>
  )
}

function EntryForm({
  initial,
  onDone,
}: {
  initial: BrowserPasswordDraft
  onDone: (saved: boolean) => void
}) {
  const t = useTranslations("BrowserPasswordsSettings")
  const { entryId } = initial
  const [draft, setDraft] = useState<BrowserPasswordDraft>(initial)
  const [showPassword, setShowPassword] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<EditFailure | null>(null)

  const field = (name: keyof BrowserPasswordEntryInput) => ({
    id: `browser-password-${name}`,
    value: draft[name],
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>
    ) => {
      const { value } = event.target
      setError(null)
      setDraft((current) => ({ ...current, [name]: value }))
    },
  })

  const save = async () => {
    setSaving(true)
    const { site, username, password, note } = draft
    const result = await (
      entryId
        ? browserPasswords("updateEntry", { entryId, username, password, note })
        : browserPasswords("addEntry", { site, username, password, note })
    ).catch(() => ({ ok: false, reason: "unavailable" }) as const)
    setSaving(false)
    if (result.ok) onDone(true)
    else setError(result.reason)
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <DialogHeader>
        <DialogTitle>{entryId ? t("editTitle") : t("addTitle")}</DialogTitle>
      </DialogHeader>
      <div className="space-y-1.5">
        <Label htmlFor="browser-password-site">{t("site")}</Label>
        <Input
          {...field("site")}
          placeholder="example.com"
          disabled={Boolean(entryId)}
          autoFocus={!entryId}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="browser-password-username">{t("username")}</Label>
        <Input {...field("username")} autoComplete="off" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="browser-password-password">{t("password")}</Label>
        <div className="flex items-center gap-2">
          <Input
            {...field("password")}
            type={showPassword ? "text" : "password"}
            autoComplete="new-password"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            title={showPassword ? t("hide") : t("show")}
            aria-label={showPassword ? t("hide") : t("show")}
            onClick={() => setShowPassword((shown) => !shown)}
          >
            {showPassword ? <EyeOff /> : <Eye />}
          </Button>
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="browser-password-note">{t("note")}</Label>
        <Textarea {...field("note")} />
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {t(`editErrors.${error}`)}
        </p>
      )}
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onDone(false)}
        >
          {t("cancel")}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={saving || !draft.password || !draft.site.trim()}
        >
          {t("save")}
        </Button>
      </DialogFooter>
    </form>
  )
}
