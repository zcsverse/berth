"use client"

import { useState } from "react"
import { Loader2, RefreshCw, Upload } from "lucide-react"
import { useTranslations } from "next-intl"
import { useDeviceErrorText } from "@/components/devices/devices"
import { formatBytes } from "@/components/devices/probe-format"
import { useMeshPanel } from "@/components/devices/use-mesh-panel"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { toErrorMessage } from "@/lib/app-error"
import {
  meshJoin,
  meshLeave,
  meshSetController,
  meshSync,
  notifyDevicesChanged,
  useDeviceSnapshotStore,
  type MeshPeerInfo,
  type MeshStatus,
} from "@/lib/devices"
import { toast } from "@/lib/notify"
import { confirmDialog } from "@/lib/platform"
import { isRemoteBrowser } from "@/lib/transport/detect"
import { hubSyncImportLocalAssets } from "@/lib/transport/hub-sync"
import { cn } from "@/lib/utils"

interface MeshDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** 组网：没入网时填守望节点与令牌加入；已入网时看状态、同步、退出。 */
export function MeshDialog({ open, onOpenChange }: MeshDialogProps) {
  const t = useTranslations("Folder.devicesPanel")
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t("mesh")}</DialogTitle>
        </DialogHeader>
        <MeshPanel />
      </DialogContent>
    </Dialog>
  )
}

function MeshPanel() {
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const controller = useDeviceSnapshotStore((s) => s.meshController)
  const [hubUrl, setHubUrl] = useState("")
  const [token, setToken] = useState("")
  const [name, setName] = useState("")
  const [busy, setBusy] = useState(false)
  const [imported, setImported] = useState("")
  const { info, error, refresh, reload } = useMeshPanel(true, busy)

  const run = async (work: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try {
      await work()
      notifyDevicesChanged()
    } catch (cause) {
      toast.error(errorText(toErrorMessage(cause)))
    } finally {
      setBusy(false)
    }
  }

  const leave = async () => {
    const result = await meshLeave()
    if (
      result.joined &&
      (await confirmDialog(t("meshLeaveMissing", { count: result.missing })))
    )
      await meshLeave(true)
    setImported("")
  }

  const importLocal = async (status: MeshStatus) => {
    setImported("")
    let report = await hubSyncImportLocalAssets()
    if (report.created > 0) {
      const counts = {
        hub: status.hubUrl ?? "",
        notes: report.byKind.knowledge?.created ?? 0,
        todos: report.byKind.todo?.created ?? 0,
        size: formatBytes(report.totalBytes),
      }
      // 未入网时导入本机库
      const confirmed = await confirmDialog(
        status.joined
          ? t("meshImportConfirm", counts)
          : t("meshImportLocalConfirm", counts)
      )
      if (!confirmed) return
      report = await hubSyncImportLocalAssets(report.preview)
    }
    setImported(
      t("meshImportResult", {
        created: report.created,
        skipped: report.skipped,
        excluded: report.excluded,
      })
    )
  }

  if (error)
    return (
      <div className="grid gap-3">
        <div role="alert" className="text-xs break-words text-destructive">
          {error}
        </div>
        <Button
          size="sm"
          variant="outline"
          className="justify-self-end"
          onClick={refresh}
        >
          {t("refresh")}
        </Button>
      </div>
    )
  if (!info)
    return (
      <Loader2 aria-label={t("mesh")} className="mx-auto size-4 animate-spin" />
    )

  const importButton = isRemoteBrowser() ? null : (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="mr-auto"
      disabled={busy}
      onClick={() => void run(() => importLocal(info))}
    >
      <Upload aria-hidden />
      {t("meshImport")}
    </Button>
  )
  const importResult = imported ? (
    <div role="status" className="text-xs text-muted-foreground">
      {imported}
    </div>
  ) : null

  if (info.joined)
    return (
      <div className="grid gap-3 text-[13px]">
        <div className="grid gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                info.hubError ? "bg-destructive" : "bg-success"
              )}
            />
            <span className="min-w-0 break-all">{info.hubUrl}</span>
          </div>
          {info.hubError ? (
            <span
              role="status"
              title={info.hubError}
              className="pl-4 text-xs text-destructive"
            >
              {t("meshHubUnavailable")}
            </span>
          ) : (
            <span className="pl-4 text-xs text-muted-foreground">
              {t(
                controller === true
                  ? "meshController"
                  : controller === false
                    ? "meshMember"
                    : "meshUnconfirmed"
              )}
            </span>
          )}
          {info.nodeId ? (
            <span
              title={info.nodeId}
              className="pl-4 font-mono text-xs text-muted-foreground"
            >
              {info.nodeId.slice(0, 12)}
            </span>
          ) : null}
        </div>
        <MeshPeers info={info} onChanged={reload} />
        {importResult}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {info.hubError ? null : importButton}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run(meshSync)}
          >
            <RefreshCw aria-hidden />
            {t("meshSync")}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => void run(leave)}
          >
            {t("meshLeave")}
          </Button>
        </div>
      </div>
    )

  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        void run(async () => {
          await meshJoin(hubUrl.trim(), token.trim(), name.trim() || undefined)
          setToken("")
        })
      }}
    >
      <Input
        value={hubUrl}
        onChange={(event) => setHubUrl(event.target.value)}
        placeholder={t("meshHubPlaceholder")}
        aria-label={t("address")}
      />
      <Input
        type="password"
        autoComplete="off"
        value={token}
        onChange={(event) => setToken(event.target.value)}
        placeholder={t("meshTokenPlaceholder")}
        aria-label={t("meshTokenPlaceholder")}
      />
      <Input
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder={t("namePlaceholder")}
        aria-label={t("namePlaceholder")}
      />
      {importResult}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {importButton}
        <Button
          type="submit"
          size="sm"
          disabled={busy || !hubUrl.trim() || !token.trim()}
        >
          {t("meshJoin")}
        </Button>
      </div>
    </form>
  )
}

/** 同网其他设备与角色；管理设备可以在这里改，守望节点是旧版时只显示。 */
function MeshPeers({
  info,
  onChanged,
}: {
  info: MeshStatus
  onChanged: () => void
}) {
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const [changing, setChanging] = useState<string | null>(null)
  const peers = info.peers.filter((peer) => peer.node_id !== info.nodeId)
  if (peers.length === 0) return null
  const editable = info.controller === true && info.assignableRoles === true

  const setRole = async (peer: MeshPeerInfo, controller: boolean) => {
    setChanging(peer.node_id)
    try {
      await meshSetController(peer.node_id, controller)
      onChanged()
    } catch (cause) {
      toast.error(errorText(toErrorMessage(cause)))
    } finally {
      setChanging(null)
    }
  }

  return (
    <ul className="max-h-60 divide-y overflow-y-auto rounded-md border">
      {peers.map((peer) => (
        <li
          key={peer.node_id}
          className="flex min-w-0 items-center gap-2 px-3 py-1.5"
        >
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              peer.online ? "bg-success" : "bg-muted-foreground/40"
            )}
          />
          <span title={peer.node_id} className="min-w-0 flex-1 truncate">
            {peer.name}
          </span>
          {peer.controller === undefined ? null : (
            <span className="shrink-0 text-xs text-muted-foreground">
              {t(peer.controller ? "meshRoleController" : "meshRoleMember")}
            </span>
          )}
          {editable ? (
            <Switch
              checked={peer.controller === true}
              disabled={changing !== null}
              aria-label={`${peer.name} · ${t("meshRoleController")}`}
              onCheckedChange={(checked) => void setRole(peer, checked)}
            />
          ) : null}
        </li>
      ))}
    </ul>
  )
}
