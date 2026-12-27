"use client"

import { useState, type ReactNode } from "react"
import { Loader2, type LucideIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  openDevicePage,
  setupDeviceSshKey,
  upgradeDevice,
} from "@/components/devices/device-actions"
import {
  MetaForm,
  TargetsForm,
  TrafficForm,
} from "@/components/devices/device-page-forms"
import { useDeviceErrorText } from "@/components/devices/devices"
import {
  formatBytes,
  formatPriceTag,
  regionFlag,
} from "@/components/devices/probe-format"
import { pollDevicesNow } from "@/components/devices/use-device-polling"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { toErrorMessage } from "@/lib/app-error"
import {
  fetchDeviceLogs,
  installDeviceBerth,
  isMeshTarget,
  notifyDevicesChanged,
  removeDevice,
  restartDeviceServe,
  useDeviceOverview,
  type Device,
  type DeviceProbeConfig,
} from "@/lib/devices"
import { toast } from "@/lib/notify"
import { confirmDialog } from "@/lib/platform"

type SaveProbe = (
  patch: Partial<DeviceProbeConfig>,
  toAll?: boolean
) => Promise<void>

/** 一台设备的管理：Berth 服务、连接、监控设置与移除；本机只有监控设置。 */
export function DeviceManageDialog({
  device,
  name,
  addrs,
  config,
  onSave,
  onClose,
}: {
  device: Device | null
  name: string
  addrs: string[]
  config: DeviceProbeConfig | null
  onSave: SaveProbe
  onClose: () => void
}) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        aria-describedby={undefined}
        className="max-w-xl gap-4 text-[13px]"
      >
        <DialogTitle className="truncate pr-10">{name}</DialogTitle>
        <ProbeSection config={config} onSave={onSave} />
        {device ? (
          <ServiceSection device={device} addrs={addrs} onLeave={onClose} />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <h3 className="font-semibold">{title}</h3>
      <div className="mt-1">{children}</div>
    </section>
  )
}

/** 延迟目标、流量上限、设备信息：各自原地展开编辑，保存成功才收起。 */
function ProbeSection({
  config,
  onSave,
}: {
  config: DeviceProbeConfig | null
  onSave: SaveProbe
}) {
  const t = useTranslations("Folder.devicesPanel")
  const [editing, setEditing] = useState<string | null>(null)
  const { meta, traffic, monitors } = config ?? {}
  const save: SaveProbe = async (patch, toAll) => {
    await onSave(patch, toAll)
    setEditing(null)
  }
  const price = formatPriceTag(
    meta?.priceAmount,
    meta?.priceCurrency,
    meta?.pricePeriod,
    {
      month: t("probe.periodMonth"),
      quarter: t("probe.periodQuarter"),
      year: t("probe.periodYear"),
      onetime: t("probe.periodOnetime"),
    }
  )
  const rows = [
    {
      id: "latency",
      value: monitors?.map((item) => item.name).join(" · "),
      Form: TargetsForm,
    },
    {
      id: "traffic",
      value: traffic?.limitBytes ? formatBytes(traffic.limitBytes) : "",
      Form: TrafficForm,
    },
    {
      id: "info",
      value: [
        meta?.region && `${regionFlag(meta.region)} ${meta.region}`.trim(),
        price,
        meta?.expiresAt,
        meta?.note,
      ]
        .filter(Boolean)
        .join(" · "),
      Form: MetaForm,
    },
  ] as const
  return (
    <Section title={t("monitoring")}>
      {rows.map(({ id, value, Form }) => {
        const open = editing === id
        const label = t(open ? "cancel" : "edit")
        return (
          <div key={id} className="border-t border-border first:border-t-0">
            <ServiceRow label={t(id)} value={value}>
              <Button
                size="xs"
                variant="outline"
                aria-expanded={open}
                aria-label={`${label} · ${t(id)}`}
                onClick={() => setEditing(open ? null : id)}
              >
                {label}
              </Button>
            </ServiceRow>
            {open ? (
              <div className="pb-3">
                <Form config={config} onSave={save} />
              </div>
            ) : null}
          </div>
        )
      })}
    </Section>
  )
}

function ServiceRow({
  label,
  value,
  children,
}: {
  label: string
  value?: string
  children?: ReactNode
}) {
  return (
    <div className="flex min-h-10 flex-wrap items-center gap-2 border-t border-border py-1 first:border-t-0">
      <span className="min-w-[7.5rem] flex-1 break-all">
        {label}
        {value ? (
          <span className="ml-2 text-xs text-muted-foreground">{value}</span>
        ) : null}
      </span>
      {children}
    </div>
  )
}

/** 对方的 Berth 服务与这台设备的连接；操作一次只跑一个。`onLeave` 在操作打开了别的页面时关掉弹窗。 */
function ServiceSection({
  device,
  addrs,
  onLeave,
}: {
  device: Device
  addrs: string[]
  onLeave: () => void
}) {
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const [busy, setBusy] = useState<string | null>(null)
  const [output, setOutput] = useState<{ op: string; text: string } | null>(
    null
  )
  const mesh = isMeshTarget(device.target)
  const version = useDeviceOverview(device.id)?.version

  const run = async (op: string, work: () => Promise<string | void>) => {
    if (busy) return
    setBusy(op)
    setOutput(null)
    try {
      const text = await work()
      if (text) setOutput({ op, text })
    } catch (error) {
      toast.error(errorText(toErrorMessage(error)))
    } finally {
      setBusy(null)
    }
  }

  const action = (
    op: string,
    label: string,
    work: () => Promise<string | void>,
    icon?: LucideIcon
  ) => {
    const Icon = busy === op ? Loader2 : icon
    return (
      <Button
        size="xs"
        variant="outline"
        disabled={busy !== null}
        onClick={() => void run(op, work)}
      >
        {Icon ? (
          <Icon aria-hidden className={busy === op ? "animate-spin" : ""} />
        ) : null}
        {label}
      </Button>
    )
  }

  return (
    <Section title={t("service")}>
      {device.node ? (
        <ServiceRow label="Berth" value={version}>
          {action("upgrade", t("selfUpdate"), async () => {
            const version = await upgradeDevice(device.id)
            notifyDevicesChanged()
            pollDevicesNow(device.id)
            return version ?? t("upToDate")
          })}
          {output?.op === "logs" ? (
            <Button
              size="xs"
              variant="outline"
              aria-expanded
              onClick={() => setOutput(null)}
            >
              {t("logs")}
            </Button>
          ) : (
            action(
              "logs",
              t("logs"),
              async () => (await fetchDeviceLogs(device.id)).logs
            )
          )}
          {action("restart", t("restartServe"), async () => {
            const result = await restartDeviceServe(device.id)
            pollDevicesNow(device.id)
            return result.output
          })}
        </ServiceRow>
      ) : mesh ? null : (
        <ServiceRow label="Berth">
          {action("install", t("installBerth"), async () => {
            await installDeviceBerth(device.id)
            notifyDevicesChanged()
          })}
        </ServiceRow>
      )}
      {output ? (
        <pre className="mb-2 max-h-64 overflow-auto rounded-lg bg-background p-2.5 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-muted-foreground">
          {output.text}
        </pre>
      ) : null}
      {mesh && addrs.length === 0 ? null : (
        <ServiceRow
          label={t("address")}
          value={mesh ? addrs.slice(0, 2).join(" · ") : device.target}
        >
          {mesh
            ? null
            : action("key", t("setupKey"), async () => {
                await setupDeviceSshKey(
                  device.target,
                  device.name,
                  device.localDir
                )
                onLeave()
              })}
        </ServiceRow>
      )}
      <ServiceRow label={t("removeDevice")}>
        <Button
          size="xs"
          variant="destructive"
          disabled={busy !== null}
          onClick={() =>
            void run("remove", async () => {
              if (
                !(await confirmDialog(
                  t("removeConfirm", { name: device.name })
                ))
              )
                return
              await removeDevice(device.id)
              notifyDevicesChanged()
              onLeave()
              openDevicePage(0)
            })
          }
        >
          {t("remove")}
        </Button>
      </ServiceRow>
    </Section>
  )
}
