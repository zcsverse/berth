"use client"

import { useState } from "react"
import { Plus, Trash2, X } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  quotaInputToBytes,
  splitBytesToQuotaInput,
} from "@/components/devices/probe-format"
import {
  applyProbeTemplate,
  getProbeTemplates,
  setProbeTemplates,
  type DeviceProbeConfig,
  type PricePeriod,
  type ProbeMonitorTarget,
  type TrafficMode,
} from "@/lib/devices"
import { toast } from "@/lib/notify"
import { toErrorMessage } from "@/lib/app-error"
import { randomUUID } from "@/lib/utils"

interface DeviceProbeConfigDialogProps {
  open: boolean
  deviceName: string
  initialConfig?: DeviceProbeConfig | null
  saving?: boolean
  onClose: () => void
  onSave: (config: DeviceProbeConfig) => Promise<void>
  onAppliedAll?: () => void
}

interface MonitorDraft {
  id: string
  name: string
  host: string
  port: string
  intervalSecs: string
}

const CURRENCIES = ["USD", "CNY", "EUR", "GBP", "HKD", "JPY"] as const
const PERIODS: PricePeriod[] = ["month", "quarter", "year", "onetime"]
const TRAFFIC_MODES: TrafficMode[] = ["both", "tx", "rx", "max"]

/** 设备探针配置弹窗：资产元数据、月流量配额、TCPing 目标列表、本地监控标记。 */
export function DeviceProbeConfigDialog(props: DeviceProbeConfigDialogProps) {
  if (!props.open) return null
  return <DeviceProbeConfigForm {...props} />
}

function DeviceProbeConfigForm({
  deviceName,
  initialConfig,
  saving = false,
  onClose,
  onSave,
  onAppliedAll,
}: DeviceProbeConfigDialogProps) {
  const t = useTranslations("Folder.devicesPanel")

  const initialMeta = initialConfig?.meta
  const initialQuota = splitBytesToQuotaInput(
    initialConfig?.traffic?.limitBytes
  )

  const [region, setRegion] = useState(initialMeta?.region ?? "")
  const [note, setNote] = useState(initialMeta?.note ?? "")
  const [priceAmount, setPriceAmount] = useState(
    initialMeta?.priceAmount != null ? String(initialMeta.priceAmount) : ""
  )
  const [priceCurrency, setPriceCurrency] = useState(
    initialMeta?.priceCurrency ?? "USD"
  )
  const [pricePeriod, setPricePeriod] = useState<PricePeriod>(
    initialMeta?.pricePeriod ?? "month"
  )
  const [expiresAt, setExpiresAt] = useState(initialMeta?.expiresAt ?? "")

  const [quotaValue, setQuotaValue] = useState(initialQuota.value)
  const [quotaUnit, setQuotaUnit] = useState<"GB" | "TB">(initialQuota.unit)
  const [resetDay, setResetDay] = useState(
    String(initialConfig?.traffic?.resetDay ?? 1)
  )
  const [trafficMode, setTrafficMode] = useState<TrafficMode>(
    initialConfig?.traffic?.mode ?? "both"
  )

  const [monitors, setMonitors] = useState<MonitorDraft[]>(() =>
    (initialConfig?.monitors ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      host: m.host,
      port: String(m.port || 443),
      intervalSecs: String(m.intervalSecs ?? 60),
    }))
  )
  const [isWatcher, setIsWatcher] = useState(Boolean(initialConfig?.isWatcher))
  const [tplBusy, setTplBusy] = useState(false)

  const buildCleanMonitors = (): ProbeMonitorTarget[] =>
    monitors
      .map((m) => {
        const host = m.host.trim()
        const name = m.name.trim() || host
        const port = Math.min(65535, Math.max(1, Number(m.port) || 443))
        const intervalSecs = Math.max(10, Number(m.intervalSecs) || 60)
        return {
          id: m.id,
          name,
          host,
          port,
          intervalSecs,
        }
      })
      .filter((m) => m.host.length > 0)

  const handleAddCnIspPreset = () => {
    const presets = [
      {
        name: t("probe.presetTelecom"),
        host: "www.chinatelecom.com.cn",
        port: 443,
        intervalSecs: 60,
      },
      {
        name: t("probe.presetUnicom"),
        host: "www.chinaunicom.com.cn",
        port: 443,
        intervalSecs: 60,
      },
      {
        name: t("probe.presetMobile"),
        host: "www.10086.cn",
        port: 443,
        intervalSecs: 60,
      },
    ]
    setMonitors((prev) => {
      const seen = new Set(
        prev
          .filter((m) => m.host.trim())
          .map((m) => `${m.host.trim().toLowerCase()}:${Number(m.port) || 443}`)
      )
      const next = [...prev]
      for (const item of presets) {
        const key = `${item.host.toLowerCase()}:${item.port}`
        if (!seen.has(key)) {
          seen.add(key)
          next.push({
            id: randomUUID(),
            name: item.name,
            host: item.host,
            port: String(item.port),
            intervalSecs: String(item.intervalSecs),
          })
        }
      }
      return next
    })
  }

  const handleLoadTemplate = async () => {
    if (tplBusy) return
    setTplBusy(true)
    try {
      const res = await getProbeTemplates()
      if (res.monitors.length === 0) return
      setMonitors((prev) => {
        const seen = new Set(
          prev
            .filter((m) => m.host.trim())
            .map(
              (m) => `${m.host.trim().toLowerCase()}:${Number(m.port) || 443}`
            )
        )
        const next = [...prev]
        for (const item of res.monitors) {
          const key = `${item.host.toLowerCase()}:${item.port}`
          if (!seen.has(key)) {
            seen.add(key)
            next.push({
              id: item.id || randomUUID(),
              name: item.name,
              host: item.host,
              port: String(item.port || 443),
              intervalSecs: String(item.intervalSecs ?? 60),
            })
          }
        }
        return next
      })
    } catch (error) {
      toast.error(toErrorMessage(error))
    } finally {
      setTplBusy(false)
    }
  }

  const handleSaveTemplate = async () => {
    const clean = buildCleanMonitors()
    if (tplBusy || clean.length === 0) return
    setTplBusy(true)
    try {
      await setProbeTemplates(clean)
    } catch (error) {
      toast.error(toErrorMessage(error))
    } finally {
      setTplBusy(false)
    }
  }

  const handleApplyToAll = async () => {
    const clean = buildCleanMonitors()
    if (tplBusy || clean.length === 0) return
    setTplBusy(true)
    try {
      await applyProbeTemplate(clean, "merge", true)
      onAppliedAll?.()
    } catch (error) {
      toast.error(toErrorMessage(error))
    } finally {
      setTplBusy(false)
    }
  }

  const handleAddMonitor = () => {
    setMonitors((prev) => [
      ...prev,
      {
        id: randomUUID(),
        name: "",
        host: "",
        port: "443",
        intervalSecs: "60",
      },
    ])
  }

  const handleUpdateMonitor = (id: string, patch: Partial<MonitorDraft>) => {
    setMonitors((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
    )
  }

  const handleRemoveMonitor = (id: string) => {
    setMonitors((prev) => prev.filter((item) => item.id !== id))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving) return

    const trimmedRegion = region.trim().toUpperCase()
    const trimmedNote = note.trim()
    const parsedPrice = priceAmount.trim()
      ? Number(priceAmount.trim())
      : undefined
    const validPrice =
      parsedPrice != null && Number.isFinite(parsedPrice) && parsedPrice >= 0
        ? parsedPrice
        : undefined
    const trimmedExpires = expiresAt.trim()

    const meta =
      trimmedRegion || trimmedNote || validPrice != null || trimmedExpires
        ? {
            ...(trimmedRegion ? { region: trimmedRegion } : {}),
            ...(trimmedNote ? { note: trimmedNote } : {}),
            ...(validPrice != null
              ? {
                  priceAmount: validPrice,
                  priceCurrency,
                  pricePeriod,
                }
              : {}),
            ...(trimmedExpires ? { expiresAt: trimmedExpires } : {}),
          }
        : undefined

    const limitBytes = quotaInputToBytes(quotaValue, quotaUnit)
    const parsedReset = Math.min(28, Math.max(1, Number(resetDay) || 1))
    const traffic = limitBytes
      ? {
          limitBytes,
          resetDay: parsedReset,
          mode: trafficMode,
        }
      : undefined

    const cleanMonitors = buildCleanMonitors()

    const nextConfig: DeviceProbeConfig = {
      ...(meta ? { meta } : {}),
      ...(traffic ? { traffic } : {}),
      ...(cleanMonitors.length > 0 ? { monitors: cleanMonitors } : {}),
      ...(isWatcher ? { isWatcher: true } : {}),
    }

    await onSave(nextConfig)
  }

  const periodLabel = (period: PricePeriod) => {
    switch (period) {
      case "month":
        return t("probe.periodMonth")
      case "quarter":
        return t("probe.periodQuarter")
      case "year":
        return t("probe.periodYear")
      case "onetime":
        return t("probe.periodOnetime")
    }
  }

  const modeLabel = (mode: TrafficMode) => {
    switch (mode) {
      case "both":
        return t("probe.modeBoth")
      case "tx":
        return t("probe.modeTx")
      case "rx":
        return t("probe.modeRx")
      case "max":
        return t("probe.modeMax")
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 标题栏 */}
        <div className="flex items-center justify-between border-b border-border/60 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
            <span>{t("probe.configTitle")}</span>
            <span className="truncate font-mono text-xs text-muted-foreground">
              {deviceName}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={t("cancel")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 表单主体 */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 text-xs">
            {/* 资产元数据 */}
            <section className="space-y-2">
              <div className="font-medium text-foreground">
                {t("probe.sectionMeta")}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.region")}
                  </span>
                  <input
                    type="text"
                    maxLength={2}
                    value={region}
                    onChange={(e) => setRegion(e.target.value.toUpperCase())}
                    placeholder="US / HK / JP"
                    className="h-7 w-full rounded border border-input bg-background px-2 font-mono text-xs uppercase outline-none focus:border-ring"
                  />
                </label>
                <label className="space-y-1 sm:col-span-2">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.note")}
                  </span>
                  <input
                    type="text"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    className="h-7 w-full rounded border border-input bg-background px-2 text-xs outline-none focus:border-ring"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.price")}
                  </span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={priceAmount}
                    onChange={(e) => setPriceAmount(e.target.value)}
                    className="h-7 w-full rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.currency")}
                  </span>
                  <select
                    value={priceCurrency}
                    onChange={(e) => setPriceCurrency(e.target.value)}
                    className="h-7 w-full rounded border border-input bg-background px-2 text-xs outline-none focus:border-ring"
                  >
                    {CURRENCIES.map((cur) => (
                      <option key={cur} value={cur}>
                        {cur}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.period")}
                  </span>
                  <select
                    value={pricePeriod}
                    onChange={(e) =>
                      setPricePeriod(e.target.value as PricePeriod)
                    }
                    className="h-7 w-full rounded border border-input bg-background px-2 text-xs outline-none focus:border-ring"
                  >
                    {PERIODS.map((p) => (
                      <option key={p} value={p}>
                        {periodLabel(p)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.expiresAt")}
                  </span>
                  <input
                    type="date"
                    value={expiresAt}
                    onChange={(e) => setExpiresAt(e.target.value)}
                    className="h-7 w-full rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
                  />
                </label>
              </div>
            </section>

            {/* 月流量配额 */}
            <section className="space-y-2 border-t border-border/50 pt-3">
              <div className="font-medium text-foreground">
                {t("probe.sectionTraffic")}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.trafficLimit")}
                  </span>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={quotaValue}
                    onChange={(e) => setQuotaValue(e.target.value)}
                    className="h-7 w-full rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.trafficUnit")}
                  </span>
                  <select
                    value={quotaUnit}
                    onChange={(e) =>
                      setQuotaUnit(e.target.value as "GB" | "TB")
                    }
                    className="h-7 w-full rounded border border-input bg-background px-2 text-xs outline-none focus:border-ring"
                  >
                    <option value="GB">GB</option>
                    <option value="TB">TB</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.resetDay")}
                  </span>
                  <input
                    type="number"
                    min="1"
                    max="28"
                    value={resetDay}
                    onChange={(e) => setResetDay(e.target.value)}
                    className="h-7 w-full rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("probe.trafficMode")}
                  </span>
                  <select
                    value={trafficMode}
                    onChange={(e) =>
                      setTrafficMode(e.target.value as TrafficMode)
                    }
                    className="h-7 w-full rounded border border-input bg-background px-2 text-xs outline-none focus:border-ring"
                  >
                    {TRAFFIC_MODES.map((m) => (
                      <option key={m} value={m}>
                        {modeLabel(m)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </section>

            {/* TCPing 探测目标 */}
            <section className="space-y-2 border-t border-border/50 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-medium text-foreground">
                  {t("probe.sectionMonitors")}
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={handleAddCnIspPreset}
                    className="flex h-6 items-center rounded border border-input bg-background px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    {t("probe.cnIspPreset")}
                  </button>
                  <button
                    type="button"
                    disabled={tplBusy}
                    onClick={() => void handleLoadTemplate()}
                    className="flex h-6 items-center rounded border border-input bg-background px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                  >
                    {t("probe.loadTemplate")}
                  </button>
                  <button
                    type="button"
                    disabled={tplBusy || monitors.length === 0}
                    onClick={() => void handleSaveTemplate()}
                    className="flex h-6 items-center rounded border border-input bg-background px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                  >
                    {t("probe.saveTemplate")}
                  </button>
                  <button
                    type="button"
                    disabled={tplBusy || monitors.length === 0}
                    onClick={() => void handleApplyToAll()}
                    className="flex h-6 items-center rounded border border-input bg-background px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                  >
                    {t("probe.applyAll")}
                  </button>
                  <button
                    type="button"
                    onClick={handleAddMonitor}
                    className="flex h-6 items-center gap-1 rounded border border-input bg-background px-2 text-[11px] hover:bg-accent"
                  >
                    <Plus className="h-3 w-3" />
                    {t("probe.addMonitor")}
                  </button>
                </div>
              </div>

              {monitors.length > 0 && (
                <div className="space-y-1.5">
                  {monitors.map((m) => (
                    <div
                      key={m.id}
                      className="grid grid-cols-12 items-center gap-1.5"
                    >
                      <input
                        type="text"
                        value={m.name}
                        onChange={(e) =>
                          handleUpdateMonitor(m.id, { name: e.target.value })
                        }
                        placeholder={t("probe.monitorName")}
                        className="col-span-3 h-7 rounded border border-input bg-background px-2 text-xs outline-none focus:border-ring"
                      />
                      <input
                        type="text"
                        value={m.host}
                        onChange={(e) =>
                          handleUpdateMonitor(m.id, { host: e.target.value })
                        }
                        placeholder={t("probe.monitorHost")}
                        className="col-span-4 h-7 rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
                      />
                      <input
                        type="number"
                        min="1"
                        max="65535"
                        value={m.port}
                        onChange={(e) =>
                          handleUpdateMonitor(m.id, { port: e.target.value })
                        }
                        placeholder={t("probe.monitorPort")}
                        className="col-span-2 h-7 rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
                      />
                      <input
                        type="number"
                        min="10"
                        value={m.intervalSecs}
                        onChange={(e) =>
                          handleUpdateMonitor(m.id, {
                            intervalSecs: e.target.value,
                          })
                        }
                        placeholder={t("probe.monitorInterval")}
                        className="col-span-2 h-7 rounded border border-input bg-background px-2 font-mono text-xs outline-none focus:border-ring"
                      />
                      <button
                        type="button"
                        onClick={() => handleRemoveMonitor(m.id)}
                        className="col-span-1 flex h-7 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        aria-label={t("remove")}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* 仅为本地标记，不启用 Hub 服务。 */}
            <section className="border-t border-border/50 pt-3">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={isWatcher}
                  onChange={(e) => setIsWatcher(e.target.checked)}
                  className="h-3.5 w-3.5 accent-primary"
                />
                <span className="font-medium text-foreground">
                  {t("probe.isWatcher")}
                </span>
              </label>
            </section>
          </div>

          {/* 底部按钮 */}
          <div className="flex items-center justify-end gap-2 border-t border-border/60 px-4 py-2.5">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="h-7 rounded border border-input bg-background px-3 text-xs hover:bg-accent disabled:opacity-40"
            >
              {t("cancel")}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="h-7 rounded bg-primary px-3 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
            >
              {t("probe.saveConfig")}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
