"use client"

import { useEffect, useRef, useState } from "react"
import { Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { useDeviceErrorText } from "@/components/devices/devices"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { toErrorMessage } from "@/lib/app-error"
import {
  addDevice,
  deviceCandidates,
  notifyDevicesChanged,
} from "@/lib/devices"

interface AddDeviceDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** 用 SSH 地址添加一台设备；要密码时才出现密码框。 */
export function AddDeviceDialog({ open, onOpenChange }: AddDeviceDialogProps) {
  const t = useTranslations("Folder.devicesPanel")
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t("addDevice")}</DialogTitle>
        </DialogHeader>
        <AddDeviceForm onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function AddDeviceForm({ onDone }: { onDone: () => void }) {
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const [name, setName] = useState("")
  const [target, setTarget] = useState("")
  const [password, setPassword] = useState("")
  const [needPassword, setNeedPassword] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [candidates, setCandidates] = useState<string[]>([])
  const passwordRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    let cancelled = false
    void deviceCandidates()
      .then((list) => {
        if (!cancelled) setCandidates(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const submit = async () => {
    const address = target.trim()
    if (!address || busy) return
    setBusy(true)
    setError(null)
    try {
      await addDevice(
        name.trim() || address,
        address,
        (needPassword && password) || undefined
      )
      notifyDevicesChanged()
      onDone()
    } catch (cause) {
      const code = toErrorMessage(cause)
      setPassword("")
      if (code === "device.authRequired" || code === "device.authFailed") {
        setNeedPassword(true)
        setTimeout(() => passwordRef.current?.focus(), 0)
      }
      setError(errorText(code))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <Input
        autoFocus
        value={target}
        onChange={(event) => {
          setTarget(event.target.value)
          setNeedPassword(false)
          setPassword("")
        }}
        placeholder={t("targetPlaceholder")}
        aria-label={t("address")}
      />
      {candidates.length > 0 ? (
        <div
          role="group"
          aria-label={t("sshConfigCandidates")}
          className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto"
        >
          {candidates.map((alias) => (
            <Button
              key={alias}
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                setTarget(alias)
                if (!name.trim()) setName(alias)
              }}
            >
              {alias}
            </Button>
          ))}
        </div>
      ) : null}
      <Input
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder={t("namePlaceholder")}
        aria-label={t("namePlaceholder")}
      />
      {needPassword ? (
        <Input
          ref={passwordRef}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder={t("passwordPlaceholder")}
          aria-label={t("passwordPlaceholder")}
        />
      ) : null}
      {error ? (
        <div role="alert" className="text-xs break-words text-destructive">
          {error}
        </div>
      ) : null}
      <Button
        type="submit"
        size="sm"
        className="justify-self-end"
        disabled={busy || !target.trim() || (needPassword && !password)}
      >
        {busy ? <Loader2 aria-hidden className="animate-spin" /> : null}
        {t("save")}
      </Button>
    </form>
  )
}
