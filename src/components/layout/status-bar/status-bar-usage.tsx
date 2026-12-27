"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { CircleAlert, RefreshCw, Server } from "lucide-react"
import { useFormatter, useTranslations } from "next-intl"
import {
  formatResetDuration,
  usageWindowParts,
  type UsageTranslator,
} from "@/lib/agent/usage-window"
import { AgentIcon } from "@/components/agent-icon"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { profilesOn, useAgentProfilesStore } from "@/hooks/use-agent-profiles"
import { useSharedAccountUsage } from "@/hooks/use-shared-account-usage"
import {
  readAccountUsage,
  subscribeProviderUsageChanged,
  subscribeProviderUsageUpdated,
  type UsageState,
  type UsageWindow,
} from "@/lib/transport/usage"
import { cn } from "@/lib/utils"

// 后端统一缓存（本地 15s / 网络 5 分钟 TTL + 429/401 冷却 + 单飞共享）+ 事件推送；前端兜底轮询 5 分钟
const USAGE_REFRESH_MS = 5 * 60 * 1000
const VISIBILITY_THROTTLE_MS = 15 * 1000
const STORAGE_KEY = "berth.statusBarUsage.v1"

function readStoredUsageStates(): UsageState[] | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as UsageState[]) : null
  } catch {
    return null
  }
}

function writeStoredUsageStates(states: UsageState[] | null): void {
  if (typeof window === "undefined" || !states) return
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(states))
  } catch {
    // 忽略存储配额或隐私模式异常
  }
}

/** SWR 容错合并：若新状态出错但旧数据可用，保留旧进度条展示，避免状态栏突变红警 */
function mergeSingleUsageState(
  old: UsageState | undefined,
  cur: UsageState
): UsageState {
  if (
    cur.status === "error" &&
    old &&
    old.status === "ready" &&
    old.windows.length > 0
  ) {
    return {
      ...old,
      diagnostics:
        cur.diagnostics.length > 0 ? cur.diagnostics : old.diagnostics,
    }
  }
  return cur
}

function mergeUsageStates(
  prev: UsageState[] | null,
  next: UsageState[]
): UsageState[] {
  if (!prev || prev.length === 0) return next
  const prevMap = new Map(prev.map((s) => [s.subject, s]))
  return next.map((cur) => mergeSingleUsageState(prevMap.get(cur.subject), cur))
}

function upsertUsageState(
  prev: UsageState[] | null,
  incoming: UsageState
): UsageState[] {
  if (!prev || prev.length === 0) return [incoming]
  const index = prev.findIndex((item) => item.subject === incoming.subject)
  if (index === -1) return [...prev, incoming]
  const next = [...prev]
  next[index] = mergeSingleUsageState(prev[index], incoming)
  return next
}

/** 未登录/不可用不打扰状态栏。 */
const VISIBLE_STATUSES = new Set(["ready", "error"])

/**
 * 紧急度配色(参考 orca):低用量保持中性,常驻 UI 安静;60%/80% 两档转黄/红。
 * 进度条填充与文字同一语义。
 */
export function barColor(percent: number): string {
  if (percent >= 80) return "bg-red-500"
  if (percent >= 60) return "bg-yellow-500"
  return "bg-muted-foreground/40"
}

export function usageTextColorClass(percent: number): string {
  if (percent >= 80) return "text-red-500"
  if (percent >= 60) return "text-yellow-500"
  return "text-foreground"
}

/** 用得最多的那个窗口：状态栏只显示它（带重置时间用于倒计时）。 */
export function topWindow(
  state: UsageState
): { label: string; percent: number; resetsAt?: number | null } | null {
  let top: {
    label: string
    percent: number
    resetsAt?: number | null
  } | null = null
  for (const window of state.windows) {
    if (typeof window.usedPercent !== "number") continue
    if (!top || window.usedPercent > top.percent) {
      top = {
        label: window.label,
        percent: window.usedPercent,
        resetsAt: window.resetsAt ?? null,
      }
    }
  }
  return top
}

/** 余量型窗口（如中转站/API 余额，只有 remaining 没有 usedPercent）。 */
function balanceWindow(state: UsageState): UsageWindow | null {
  for (const window of state.windows) {
    if (
      typeof window.remaining === "number" ||
      typeof window.used === "number"
    ) {
      return window
    }
  }
  return null
}

const BALANCE_BASE_KEY = "berth.statusBarUsage.balanceBase.v1"

/** 余额账号的满额：接口只给余额，取上次充值后的余额；`last` 是最近一次读到的，用来认出充值。 */
type BalanceBases = Record<string, { base: number; last: number }>

function readBalanceBases(): BalanceBases {
  if (typeof window === "undefined") return {}
  try {
    const parsed = JSON.parse(
      window.localStorage.getItem(BALANCE_BASE_KEY) ?? "{}"
    )
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

// 换了币种就是另一笔余额
const balanceKey = (state: UsageState, balance: UsageWindow) =>
  `${state.subject}:${balance.unit ?? ""}`

/** 按新读到的余额更新满额：涨了 5% 以上算充值，从新余额重新算起；小幅回升（退款、舍入）不算。 */
export function nextBalanceBases(
  prev: BalanceBases,
  states: readonly UsageState[]
): BalanceBases {
  const next = { ...prev }
  for (const state of states) {
    const balance = balanceWindow(state)
    if (state.status !== "ready" || typeof balance?.remaining !== "number")
      continue
    const { remaining } = balance
    const key = balanceKey(state, balance)
    const old = prev[key]
    const recharged = !old || remaining - old.last > old.base * 0.05
    next[key] = {
      base: recharged ? remaining : Math.max(old.base, remaining),
      last: remaining,
    }
  }
  return next
}

/** 余额账号用掉的百分比；同时给了已用与余额的直接算。 */
function balancePercent(
  state: UsageState,
  balance: UsageWindow,
  bases: BalanceBases
): number {
  const { used, remaining } = balance
  if (typeof remaining !== "number") return 0
  if (remaining <= 0) return 100
  const base =
    typeof used === "number"
      ? used + remaining
      : (bases[balanceKey(state, balance)]?.base ?? remaining)
  return Math.max(0, Math.round((1 - remaining / base) * 100))
}

function formatCompactBalance(window: UsageWindow): string {
  const value =
    typeof window.remaining === "number" ? window.remaining : window.used
  if (typeof value !== "number") return ""
  const formatted = Number.isInteger(value) ? String(value) : value.toFixed(2)
  return window.unit ? `${formatted} ${window.unit}` : formatted
}

/** agent 目录名 → 显示名(优先后端下发的 label，其次查 tool.json 身份，查不到退目录名)。 */
export function agentName(
  subjects: Map<string, string>,
  subject: string
): string {
  return subjects.get(subject) ?? subject
}

function subjectDisplayName(
  subjects: Map<string, string>,
  state: UsageState
): string {
  if (state.label?.trim()) return state.label.trim()
  return agentName(subjects, state.subject)
}

function SubjectIcon({
  state,
  className,
}: {
  state: UsageState
  className?: string
}) {
  if (state.providerId != null || state.subject.startsWith("provider:")) {
    return <Server className={className} />
  }
  // 用量是本机账号的（`read_account_usage`），Agent 按本机认。
  return (
    <AgentIcon agentType={state.subject} device={0} className={className} />
  )
}

/** 圆环颜色：绿 → 60% 黄 → 75% 红。 */
function ringColor(percent: number): string {
  if (percent >= 75) return "destructive"
  return percent >= 60 ? "warning" : "success"
}

/** 状态栏的一个账号：图标外套一圈用量，名称与数字在悬停提示里；读取失败的没有圈，跟一个告警图标。 */
function UsageItem({
  state,
  title,
  percent,
  children,
}: {
  state: UsageState
  title: string
  percent?: number
  children?: ReactNode
}) {
  return (
    <span
      role="img"
      aria-label={title}
      title={title}
      className="flex items-center gap-1.5"
    >
      {percent == null ? (
        <SubjectIcon state={state} className="size-3.5 shrink-0" />
      ) : (
        <span className="relative flex size-5 shrink-0 items-center justify-center">
          <span
            data-usage-ring={ringColor(percent)}
            data-percent={percent}
            className="absolute inset-0 rounded-full"
            style={{
              background: `conic-gradient(var(--${ringColor(percent)}) ${percent}%, color-mix(in oklab, var(--foreground) 14%, transparent) 0)`,
              mask: "radial-gradient(closest-side, transparent calc(100% - 2.5px), black calc(100% - 2px))",
            }}
          />
          <SubjectIcon state={state} className="size-[0.6875rem] shrink-0" />
        </span>
      )}
      {children}
    </span>
  )
}

/** Popover 里的单个窗口行:窗口标签 + 进度条(有百分比时) + 统一口径的使用量/重置。 */
export function WindowRow({
  window,
  now,
}: {
  window: UsageWindow
  now: number
}) {
  const t = useTranslations("Folder.statusBar.usage")
  const percent =
    typeof window.usedPercent === "number" ? window.usedPercent : null
  const parts = usageWindowParts(window, t as unknown as UsageTranslator, now)

  return (
    <div className="flex items-center gap-2">
      <span className="w-12 shrink-0 truncate text-[11px] font-medium text-muted-foreground">
        {window.label}
      </span>
      {percent !== null && (
        <>
          <span className="h-[5px] w-8 shrink-0 overflow-hidden rounded-full bg-muted">
            <span
              className={`block h-full rounded-full ${barColor(percent)}`}
              style={{ width: `${percent}%` }}
            />
          </span>
          <span
            className={`w-9 shrink-0 tabular-nums text-[11px] ${usageTextColorClass(percent)}`}
          >
            {percent}%
          </span>
        </>
      )}
      {parts.usage && percent === null && (
        <span className="shrink-0 tabular-nums text-[11px]">{parts.usage}</span>
      )}
      {parts.reset && (
        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
          {parts.reset}
        </span>
      )}
    </div>
  )
}

export interface StatusBarUsageProps {
  onStatesChange?: (states: UsageState[] | null) => void
  className?: string
}

/** 弹层里的一个账号；`children` 是名称右侧的附加信息。 */
function AccountUsage({
  state,
  name,
  now,
  children,
}: {
  state: UsageState
  name: string
  now: number
  children?: ReactNode
}) {
  const t = useTranslations("Folder.statusBar.usage")
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2 text-xs font-medium">
        <span className="flex size-5 shrink-0 items-center justify-center rounded border border-border bg-secondary/50">
          <SubjectIcon state={state} className="size-3" />
        </span>
        <span className="shrink-0">{name}</span>
        {state.planType && (
          <span className="shrink-0 font-normal text-muted-foreground">
            · {state.planType}
          </span>
        )}
        {state.status === "error" && (
          <span className="text-red-500">{t("error")}</span>
        )}
        {children}
      </div>
      {state.windows.length === 0 ? (
        <div className="pl-7 text-xs text-muted-foreground">{t("noData")}</div>
      ) : (
        <div className="space-y-1.5 pl-7">
          {state.windows.map((window) => (
            <WindowRow key={window.id} window={window} now={now} />
          ))}
        </div>
      )}
      {state.diagnostics
        .filter((diagnostic) => diagnostic.severity === "error")
        .map((diagnostic, index) => (
          <div
            key={index}
            className="break-words pl-7 text-[10px] text-red-400"
          >
            {diagnostic.message}
          </div>
        ))}
    </div>
  )
}

export function StatusBarUsage({
  onStatesChange,
  className,
}: StatusBarUsageProps = {}) {
  const t = useTranslations("Folder.statusBar.usage")
  const format = useFormatter()
  const agents = useAgentProfilesStore((state) => profilesOn(state, 0).agents)
  const shared = useSharedAccountUsage()
  // 刷新页面直接从本地快照秒显，不闪白消失
  const [states, setStates] = useState<UsageState[] | null>(() =>
    readStoredUsageStates()
  )
  const [now, setNow] = useState(() => Date.now())
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const inFlight = useRef(false)
  const lastSuccessAt = useRef(0)

  const load = useCallback(
    async (force = false, options?: { throttle?: boolean }) => {
      if (inFlight.current) return
      if (
        !force &&
        options?.throttle &&
        lastSuccessAt.current > 0 &&
        Date.now() - lastSuccessAt.current < VISIBILITY_THROTTLE_MS
      ) {
        return
      }
      inFlight.current = true
      if (force) setRefreshing(true)
      try {
        const next = await readAccountUsage(force)
        setStates((prev) => {
          const merged = mergeUsageStates(prev, next)
          writeStoredUsageStates(merged)
          return merged
        })
        lastSuccessAt.current = Date.now()
        setNow(Date.now())
      } catch {
        // command reject:保留旧值,下一轮轮询再试。
      } finally {
        inFlight.current = false
        if (force) setRefreshing(false)
      }
    },
    []
  )

  useEffect(() => {
    onStatesChange?.(states)
  }, [states, onStatesChange])

  const [balanceBases, setBalanceBases] = useState(readBalanceBases)
  useEffect(() => {
    if (!states) return
    // 以存着的为准：别的窗口可能已经认出过充值
    const next = nextBalanceBases(readBalanceBases(), states)
    try {
      window.localStorage.setItem(BALANCE_BASE_KEY, JSON.stringify(next))
    } catch {
      // 存不下只影响下次启动后的满额
    }

    setBalanceBases(next)
  }, [states])

  useEffect(() => {
    const timeout = window.setTimeout(() => void load(false), 0)
    const tick = () => {
      if (document.visibilityState === "visible")
        void load(false, { throttle: true })
    }
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(false)
    }, USAGE_REFRESH_MS)
    // 每分钟刷新一次倒计时基准时间，底栏倒计时自动更新
    const clock = window.setInterval(() => {
      if (document.visibilityState === "visible") setNow(Date.now())
    }, 60 * 1000)
    const onVisibility = () => {
      if (document.visibilityState === "visible") tick()
    }
    document.addEventListener("visibilitychange", onVisibility)

    let cancelled = false
    const unsubs: Array<() => void> = []
    if (typeof subscribeProviderUsageUpdated === "function") {
      void subscribeProviderUsageUpdated((updated) => {
        if (cancelled) return
        setStates((prev) => {
          const next = upsertUsageState(prev, updated)
          writeStoredUsageStates(next)
          return next
        })
        setNow(Date.now())
      }).then((unsub) => {
        if (cancelled) unsub()
        else unsubs.push(unsub)
      })
    }
    if (typeof subscribeProviderUsageChanged === "function") {
      void subscribeProviderUsageChanged(() => {
        if (cancelled) return
        // 后端已精确失效变更的那条缓存，这里传 force=false，未变更项直接命中缓存不重发请求
        void load(false)
      }).then((unsub) => {
        if (cancelled) unsub()
        else unsubs.push(unsub)
      })
    }

    return () => {
      cancelled = true
      window.clearTimeout(timeout)
      window.clearInterval(interval)
      window.clearInterval(clock)
      document.removeEventListener("visibilitychange", onVisibility)
      for (const unsub of unsubs) unsub()
    }
  }, [load])

  // 打开弹层走缓存读取（不再每次强刷），并启动 10 秒倒计时时钟
  useEffect(() => {
    if (!popoverOpen) return
    void load(false)
    setNow(Date.now())
    const interval = window.setInterval(() => {
      setNow(Date.now())
    }, 10000)
    return () => window.clearInterval(interval)
  }, [popoverOpen, load])

  const subjects = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent.name])),
    [agents]
  )

  const visible = (states ?? []).filter(
    (state) =>
      VISIBLE_STATUSES.has(state.status) &&
      (state.status === "error" || state.windows.length > 0)
  )

  if (visible.length === 0) return null
  // 其他设备上登录的别的账号，只在弹层里列
  const others = shared
    .filter((state) => !state.own && state.windows.length > 0)
    .sort((a, b) => a.device.localeCompare(b.device))
  // 0% 也正常显示，确保所有已启用账号在底栏可见
  const barStates = visible

  return (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <PopoverTrigger asChild>
        <button
          className={cn(
            "flex items-center gap-3 transition-colors hover:text-foreground",
            className
          )}
          data-berth-status-usage-trigger
        >
          <span className="sr-only">{t("title")}</span>
          {barStates.map((state) => {
            const name = subjectDisplayName(subjects, state)
            const top = state.status === "error" ? null : topWindow(state)
            if (top) {
              const countdown =
                typeof top.resetsAt === "number" && top.resetsAt > 0
                  ? formatResetDuration(top.resetsAt - now)
                  : null
              return (
                <UsageItem
                  key={state.subject}
                  state={state}
                  title={[name, `${top.label} ${top.percent}%`, countdown]
                    .filter(Boolean)
                    .join(" · ")}
                  percent={top.percent}
                />
              )
            }
            const balance =
              state.status === "error" ? null : balanceWindow(state)
            if (balance) {
              return (
                <UsageItem
                  key={state.subject}
                  state={state}
                  title={`${name} · ${formatCompactBalance(balance)}`}
                  percent={balancePercent(state, balance, balanceBases)}
                />
              )
            }
            return (
              <UsageItem key={state.subject} state={state} title={name}>
                <CircleAlert className="size-3.5 shrink-0 text-destructive" />
              </UsageItem>
            )
          })}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        className="w-80 p-3"
        data-berth-status-usage-content
      >
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">
            {t("title")}
          </span>
          <button
            type="button"
            className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            onClick={() => void load(true)}
            disabled={refreshing}
            aria-label="Refresh"
            data-berth-status-usage-refresh
          >
            <RefreshCw className={cn("size-3", refreshing && "animate-spin")} />
          </button>
        </div>
        <div className="max-h-96 space-y-3 overflow-y-auto">
          {visible.map((state) => (
            <AccountUsage
              key={state.subject}
              state={state}
              name={subjectDisplayName(subjects, state)}
              now={now}
            />
          ))}
          {others.length > 0 && (
            <div
              className="space-y-3 border-t pt-3"
              data-berth-status-usage-others
            >
              {others.map((state, index) => (
                <AccountUsage
                  key={`${state.device}:${state.subject}:${index}`}
                  state={state}
                  name={subjectDisplayName(subjects, state)}
                  now={now}
                >
                  <span
                    className="ml-auto min-w-0 truncate font-normal text-muted-foreground"
                    title={state.device}
                  >
                    {state.device}
                  </span>
                  {state.updatedAt ? (
                    <span className="shrink-0 text-[10px] font-normal text-muted-foreground">
                      {format.relativeTime(state.updatedAt, now)}
                    </span>
                  ) : null}
                </AccountUsage>
              ))}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
