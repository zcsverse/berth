"use client"

import { useState, type ComponentProps, type ReactNode } from "react"
import { Plus, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { useDeviceErrorText } from "@/components/devices/devices"
import {
  quotaInputToBytes,
  splitBytesToQuotaInput,
} from "@/components/devices/probe-format"
import { Button } from "@/components/ui/button"
import { toErrorMessage } from "@/lib/app-error"
import type { DeviceProbeConfig, PricePeriod, TrafficMode } from "@/lib/devices"
import { toast } from "@/lib/notify"
import { cn, randomUUID } from "@/lib/utils"

interface FormProps {
  config: DeviceProbeConfig | null
  /** 只交这一块；`toAll` 时探测目标同时加到全部设备。 */
  onSave: (patch: Partial<DeviceProbeConfig>, toAll?: boolean) => Promise<void>
}

const CURRENCIES = ["USD", "CNY", "EUR", "GBP", "HKD", "JPY"] as const
const PERIODS = {
  month: "probe.periodMonth",
  quarter: "probe.periodQuarter",
  year: "probe.periodYear",
  onetime: "probe.periodOnetime",
} as const satisfies Record<PricePeriod, string>
const TRAFFIC_MODES = {
  both: "probe.modeBoth",
  tx: "probe.modeTx",
  rx: "probe.modeRx",
  max: "probe.modeMax",
} as const satisfies Record<TrafficMode, string>

const CONTROL =
  "h-7.5 w-full min-w-0 rounded-md border border-input bg-background px-2 text-[13px] text-foreground outline-none focus:border-ring"

function Field({
  label,
  ...props
}: ComponentProps<"input"> & { label: string }) {
  return (
    <label className="grid min-w-0 gap-1 text-xs text-muted-foreground">
      {label}
      <input {...props} className={cn(CONTROL, props.className)} />
    </label>
  )
}

function Choice({
  label,
  options,
  ...props
}: ComponentProps<"select"> & {
  label: string
  options: ReadonlyArray<readonly [value: string, label: string]>
}) {
  return (
    <label className="grid min-w-0 gap-1 text-xs text-muted-foreground">
      {label}
      <select {...props} className={CONTROL}>
        {options.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
    </label>
  )
}

/** 表单外框：保存期间不能再点，失败时弹出原因并留着填的内容。 */
function EditForm({
  onSubmit,
  actions,
  children,
}: {
  /** `action` 是所点提交按钮的 `value`，普通保存为空串。 */
  onSubmit: (data: FormData, action: string) => Promise<void>
  actions?: ReactNode
  children: ReactNode
}) {
  const t = useTranslations("Folder.devicesPanel")
  const errorText = useDeviceErrorText()
  const [busy, setBusy] = useState(false)
  return (
    <form
      className="mt-2.5 border-t border-border pt-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (busy) return
        const submitter = (event.nativeEvent as SubmitEvent).submitter
        setBusy(true)
        void onSubmit(
          new FormData(event.currentTarget),
          (submitter as HTMLButtonElement | null)?.value ?? ""
        )
          .catch((error) => toast.error(errorText(toErrorMessage(error))))
          .finally(() => setBusy(false))
      }}
    >
      <fieldset disabled={busy} className="min-w-0">
        {children}
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          {actions}
          <Button type="submit" size="xs">
            {t("probe.saveConfig")}
          </Button>
        </div>
      </fieldset>
    </form>
  )
}

const GRID =
  "grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] items-end gap-2.5"

/** 地区、费用、到期日、备注。 */
export function MetaForm({ config, onSave }: FormProps) {
  const t = useTranslations("Folder.devicesPanel")
  const meta = config?.meta
  return (
    <EditForm
      onSubmit={(data) => {
        const text = (name: string) =>
          String(data.get(name) ?? "").trim() || undefined
        const price = text("price")
        const next = {
          region: text("region")?.toUpperCase(),
          note: text("note"),
          expiresAt: text("expiresAt"),
          ...(price
            ? {
                priceAmount: Number(price),
                priceCurrency: text("currency"),
                pricePeriod: text("period") as PricePeriod,
              }
            : {}),
        }
        return onSave({ meta: next })
      }}
    >
      <div className={GRID}>
        <Field
          label={t("probe.region")}
          name="region"
          maxLength={2}
          pattern="[A-Za-z]{2}"
          placeholder="JP"
          defaultValue={meta?.region}
          className="uppercase placeholder:normal-case"
        />
        <Field
          label={t("probe.price")}
          name="price"
          type="number"
          min="0"
          step="0.01"
          defaultValue={meta?.priceAmount}
        />
        <Choice
          label={t("probe.currency")}
          name="currency"
          defaultValue={meta?.priceCurrency ?? "CNY"}
          options={CURRENCIES.map((code) => [code, code])}
        />
        <Choice
          label={t("probe.period")}
          name="period"
          defaultValue={meta?.pricePeriod ?? "month"}
          options={Object.entries(PERIODS).map(([id, key]) => [id, t(key)])}
        />
        <Field
          label={t("probe.expiresAt")}
          name="expiresAt"
          type="date"
          defaultValue={meta?.expiresAt}
        />
        <Field label={t("probe.note")} name="note" defaultValue={meta?.note} />
      </div>
    </EditForm>
  )
}

/** 每月流量上限；上限清空即不再统计。 */
export function TrafficForm({ config, onSave }: FormProps) {
  const t = useTranslations("Folder.devicesPanel")
  const traffic = config?.traffic
  const quota = splitBytesToQuotaInput(traffic?.limitBytes)
  return (
    <EditForm
      onSubmit={(data) => {
        const limitBytes = quotaInputToBytes(
          String(data.get("limit")),
          data.get("unit") as "GB" | "TB"
        )
        return onSave({
          traffic: limitBytes
            ? {
                limitBytes,
                resetDay: Number(data.get("resetDay")) || 1,
                mode: data.get("mode") as TrafficMode,
              }
            : undefined,
        })
      }}
    >
      <div className={GRID}>
        <Field
          label={t("probe.trafficLimit")}
          name="limit"
          type="number"
          min="0"
          step="any"
          defaultValue={quota.value}
        />
        <Choice
          label={t("probe.trafficUnit")}
          name="unit"
          defaultValue={quota.unit}
          options={[
            ["GB", "GB"],
            ["TB", "TB"],
          ]}
        />
        <Field
          label={t("probe.resetDay")}
          name="resetDay"
          type="number"
          min="1"
          max="28"
          defaultValue={traffic?.resetDay ?? 1}
        />
        <Choice
          label={t("probe.trafficMode")}
          name="mode"
          defaultValue={traffic?.mode ?? "both"}
          options={Object.entries(TRAFFIC_MODES).map(([id, key]) => [
            id,
            t(key),
          ])}
        />
      </div>
    </EditForm>
  )
}

interface TargetDraft {
  id: string
  name: string
  host: string
  port: string
  intervalSecs: string
}

const draft = (name = "", host = ""): TargetDraft => ({
  id: randomUUID(),
  name,
  host,
  port: "443",
  intervalSecs: "60",
})

const CN_ISPS = [
  ["probe.presetTelecom", "www.chinatelecom.com.cn"],
  ["probe.presetUnicom", "www.chinaunicom.com.cn"],
  ["probe.presetMobile", "www.10086.cn"],
] as const

/** 延迟探测目标；没填地址的行不保存。 */
export function TargetsForm({ config, onSave }: FormProps) {
  const t = useTranslations("Folder.devicesPanel")
  const [targets, setTargets] = useState<TargetDraft[]>(() => {
    const saved = (config?.monitors ?? []).map((item) => ({
      id: item.id,
      name: item.name,
      host: item.host,
      port: String(item.port),
      intervalSecs: String(item.intervalSecs ?? 60),
    }))
    return saved.length > 0 ? saved : [draft()]
  })

  const columns = [
    ["name", t("probe.monitorName"), {}],
    ["host", t("probe.monitorHost"), {}],
    ["port", t("probe.monitorPort"), { type: "number", min: 1, max: 65535 }],
    ["intervalSecs", t("probe.monitorInterval"), { type: "number", min: 10 }],
  ] as const
  const row = "grid grid-cols-[1fr_1.6fr_4rem_4rem_1.75rem] items-center gap-2"

  return (
    <EditForm
      onSubmit={(_, action) =>
        onSave(
          {
            monitors: targets
              .filter((item) => item.host.trim())
              .map((item) => ({
                id: item.id,
                name: item.name.trim() || item.host.trim(),
                host: item.host.trim(),
                port: Number(item.port) || 443,
                intervalSecs: Number(item.intervalSecs) || 60,
              })),
          },
          action === "all"
        )
      }
      actions={
        <>
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="mr-auto"
            onClick={() => setTargets((prev) => [...prev, draft()])}
          >
            <Plus aria-hidden />
            {t("probe.addMonitor")}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() =>
              setTargets((prev) => {
                const kept = prev.filter((item) => item.host.trim())
                const hosts = new Set(kept.map((item) => item.host.trim()))
                return [
                  ...kept,
                  ...CN_ISPS.filter(([, host]) => !hosts.has(host)).map(
                    ([key, host]) => draft(t(key), host)
                  ),
                ]
              })
            }
          >
            {t("probe.cnIspPreset")}
          </Button>
          <Button
            type="submit"
            size="xs"
            variant="outline"
            value="all"
            disabled={!targets.some((item) => item.host.trim())}
          >
            {t("probe.applyAll")}
          </Button>
        </>
      }
    >
      <div className={cn(row, "text-xs text-muted-foreground")}>
        {columns.map(([key, label]) => (
          <span key={key} className="truncate">
            {label}
          </span>
        ))}
      </div>
      {targets.map((item) => (
        <div key={item.id} className={cn(row, "mt-1.5")}>
          {columns.map(([key, label, props]) => (
            <input
              key={key}
              {...props}
              aria-label={label}
              value={item[key]}
              onChange={(event) => {
                const { value } = event.target
                setTargets((prev) =>
                  prev.map((other) =>
                    other.id === item.id ? { ...other, [key]: value } : other
                  )
                )
              }}
              className={CONTROL}
            />
          ))}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title={t("remove")}
            aria-label={t("remove")}
            onClick={() =>
              setTargets((prev) => prev.filter((other) => other.id !== item.id))
            }
          >
            <X aria-hidden />
          </Button>
        </div>
      ))}
    </EditForm>
  )
}
