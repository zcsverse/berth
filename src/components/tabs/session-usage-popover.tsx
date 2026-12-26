"use client"

import { useEffect, useRef, useState } from "react"
import { Loader2 } from "lucide-react"
import { useFormatter, useTranslations } from "next-intl"
import {
  barColor,
  usageTextColorClass,
  WindowRow,
} from "@/components/layout/status-bar/status-bar-usage"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { toErrorMessage } from "@/lib/app-error"
import { deviceOf } from "@/lib/transport/device"
import {
  readAccountUsage,
  readSessionUsage,
  type SessionUsage,
  type UsageState,
} from "@/lib/transport/usage"

/** 列几个工具。 */
const TOOLS = 5

function Meter({
  label,
  percent,
  children,
}: {
  label: string
  percent: number
  children?: React.ReactNode
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-16 shrink-0 text-muted-foreground">{label}</span>
      <span className="h-[5px] min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
        <span
          className={`block h-full rounded-full ${barColor(percent)}`}
          style={{ width: `${Math.min(100, percent)}%` }}
        />
      </span>
      <span className={usageTextColorClass(percent)}>{percent}%</span>
      {children}
    </div>
  )
}

/** 会话此刻的账号、上下文、累计用量与工具占用；打开时读一次，不轮询。 */
export function SessionUsagePopover({
  tabId,
  terminalId,
  onClose,
}: {
  tabId: string
  terminalId: string
  onClose: () => void
}) {
  const t = useTranslations("SessionUsage")
  const format = useFormatter()
  const [usage, setUsage] = useState<SessionUsage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [accounts, setAccounts] = useState<UsageState[]>([])
  const [now] = useState(() => Date.now())
  const anchor = useRef({
    getBoundingClientRect: () =>
      document
        .querySelector(`[data-tab-id="${CSS.escape(tabId)}"]`)
        ?.getBoundingClientRect() ?? new DOMRect(),
  })

  useEffect(() => {
    let live = true
    readSessionUsage(terminalId).then(
      (next) => live && setUsage(next),
      (cause: unknown) => live && setError(toErrorMessage(cause))
    )
    // 余量走状态栏的缓存，是本机账号的；对方设备上的终端不拿本机的充数。
    if (deviceOf(terminalId) === 0) {
      readAccountUsage(false).then(
        (next) => live && setAccounts(next),
        () => {}
      )
    }
    return () => {
      live = false
    }
  }, [terminalId])

  const tokens = (value: number) =>
    format.number(value, { notation: "compact", maximumFractionDigits: 1 })
  const quota =
    usage?.accountKnown &&
    accounts.find((state) =>
      usage.provider
        ? state.providerId != null && state.label === usage.provider
        : state.subject === usage.agentId
    )
  const share = (part: number, whole: number) =>
    whole > 0 ? Math.floor((part * 100) / whole) : 0

  const body = (usage: SessionUsage) => {
    const { context, window, total } = usage
    const percent = context != null && window ? share(context, window) : null
    // 两个百分比差不多时，压缩窗口就是上限，不重复显示。
    const compact =
      usage.compactPercent != null &&
      percent != null &&
      Math.abs(usage.compactPercent - percent) > 1
        ? usage.compactPercent
        : null
    const totals = [
      ["requests", format.number(usage.requests)],
      [
        "hitRate",
        `${share(total.cacheRead, total.input + total.cacheRead + total.cacheWrite)}%`,
      ],
      ["input", tokens(total.input)],
      ["output", tokens(total.output)],
      ["cacheRead", tokens(total.cacheRead)],
      ["cacheWrite", tokens(total.cacheWrite)],
    ] as const
    return (
      <>
        <div className="flex items-baseline justify-between gap-2">
          <span className="truncate font-medium">{usage.model}</span>
          {usage.accountKnown && (
            <span className="truncate text-muted-foreground">
              {usage.provider ?? t("ownLogin")}
            </span>
          )}
        </div>
        {quota && quota.windows.length > 0 && (
          <div className="space-y-1.5">
            {quota.windows.map((window) => (
              <WindowRow key={window.id} window={window} now={now} />
            ))}
          </div>
        )}
        <div className="space-y-1.5 border-t pt-2.5">
          {percent != null ? (
            <Meter label={t("context")} percent={percent} />
          ) : null}
          {compact != null && (
            <Meter label={t("compactWindow")} percent={compact} />
          )}
          <div className="flex justify-between text-muted-foreground">
            <span>
              {context != null
                ? window
                  ? `${tokens(context)} / ${tokens(window)}`
                  : `${t("context")} ${tokens(context)}`
                : usage.compactions > 0
                  ? t("justCompacted")
                  : t("noRequest")}
            </span>
            {usage.compactions > 0 && context != null && (
              <span>{t("compactions", { count: usage.compactions })}</span>
            )}
          </div>
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 border-t pt-2.5">
          {totals.map(([key, value]) => (
            <div key={key} className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t(key)}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {usage.tools.length > 0 && (
          <div className="space-y-1 border-t pt-2.5">
            <div className="text-muted-foreground">{t("tools")}</div>
            {usage.tools.slice(0, TOOLS).map((tool) => (
              <div
                key={tool.name}
                className="flex gap-2"
                title={`${tokens(tool.largest)} · ${tool.largestCall}`}
              >
                <span className="min-w-0 flex-1 truncate">{tool.name}</span>
                <span className="shrink-0 text-muted-foreground">
                  {t("calls", { count: tool.calls })}
                </span>
                <span className="w-12 shrink-0 text-right">
                  {tokens(tool.tokens)}
                </span>
              </div>
            ))}
          </div>
        )}
      </>
    )
  }

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        align="start"
        className="w-80 gap-2.5 p-3 text-xs tabular-nums"
        // 右键菜单关闭时会把焦点还给标签，不能因此关掉弹层
        onFocusOutside={(event) => event.preventDefault()}
      >
        {error ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : usage ? (
          body(usage)
        ) : (
          <Loader2
            aria-label={t("loading")}
            className="size-4 animate-spin text-muted-foreground"
          />
        )}
      </PopoverContent>
    </Popover>
  )
}
