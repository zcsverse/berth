import { getTransport, type UnsubscribeFn } from "@/lib/transport"

/**
 * 用量与站点余额的 IPC facade(前端)——声明驱动,与后端同名文件对应:
 * `src-tauri/core/berth-core/src/model_provider/usage.rs`(用量)、`model_provider/balance.rs`(站点余额)、
 * `model_provider/declared.rs`(通用声明式查询)。wire 类型镜像 Rust serde(camelCase)形状。
 */

/** 执行结果状态(与 Rust `UsageStatus` 一致)。 */
export type UsageStatus = "ready" | "missing" | "unavailable" | "error"

/** 一个用量窗口(百分比 / 余量 / 重置时间,按声明命中的字段才有值)。 */
export interface UsageWindow {
  id: string
  label: string
  usedPercent?: number | null
  /** 绝对值用量（上游只给数值、不给分母时展示）。 */
  used?: number | null
  remaining?: number | null
  unit?: string | null
  windowMinutes?: number | null
  resetsAt?: number | null
}

export interface UsageDiagnostic {
  severity: string
  message: string
}

export interface UsageState {
  /** agent 目录名(tools/<id>),站点余额模板 id,或 API 档案(`provider:<id>`)。 */
  subject: string
  /** 可选展示名（如 API 服务商档案名）。 */
  label?: string | null
  /** 若来自数据库里的 API 服务商档案，记录其 id。 */
  providerId?: number | null
  status: UsageStatus
  planType?: string | null
  windows: UsageWindow[]
  updatedAt?: number | null
  diagnostics: UsageDiagnostic[]
}

/**
 * 聚合读取工具资产用量 + 钉选到状态栏的 API 服务商余额（走后端统一缓存 + 429 退避）。
 * 坏声明/网络失败折叠为对应 status,正常不 reject。
 */
export async function readAccountUsage(force?: boolean): Promise<UsageState[]> {
  if (typeof force === "boolean") {
    return getTransport().call("read_account_usage", { force })
  }
  return getTransport().call("read_account_usage")
}

/**
 * 按档案 api_url 匹配内置站点模板查余额(设置页点按查询,不自动调用)。
 * 传入 providerId/providerName 时，后端同步写入统一缓存并广播给状态栏。
 */
export async function fetchProviderBalance(params: {
  apiUrl: string
  apiKey: string
  providerId?: number | null
  providerName?: string | null
}): Promise<UsageState> {
  return getTransport().call("fetch_provider_balance", {
    apiUrl: params.apiUrl,
    apiKey: params.apiKey,
    providerId: params.providerId ?? null,
    providerName: params.providerName ?? null,
  })
}

/**
 * 按 Agent 类型查询账户配额与用量。
 */
export async function fetchOfficialAccountUsage(params: {
  agentType: string
}): Promise<UsageState> {
  return getTransport().call("fetch_official_account_usage", {
    agentType: params.agentType,
  })
}

/** 切换订阅类账号用量在状态栏的可见性。 */
export async function setUsageVisibility(
  subject: string,
  visible: boolean
): Promise<void> {
  return getTransport().call("set_usage_visibility", { subject, visible })
}

/** 聚合 Token 用量汇总（与后端 `telemetry::TokenUsageSummary` 一致）。 */
export interface TokenUsageSummary {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  avgTtftMs: number
}

export interface DailyTokenUsage {
  day: string
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
}

export interface ModelTokenUsage {
  model: string
  agent: string
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  avgTtftMs: number
}

export interface ToolUsageSummary {
  toolName: string
  agent: string
  calls: number
  successCalls: number
  avgDurationMs: number
}

export interface TelemetryEventRow {
  id: number
  kind: "request" | "tool" | string
  createdAtMs: number
  agent: string
  model: string
  toolName: string
  reasoningEffort: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  durationMs: number
  success: boolean
}

export interface ProviderTokenUsageReport {
  providerKey: string
  days: number
  summary: TokenUsageSummary
  daily: DailyTokenUsage[]
  byModel: ModelTokenUsage[]
  byTool: ToolUsageSummary[]
  recent: TelemetryEventRow[]
}

/** 按服务商/订阅标识与时间窗口（近 `days` 天）查询聚合 Token 用量。 */
export async function readProviderTokenUsage(
  providerKey: string,
  days = 14
): Promise<ProviderTokenUsageReport> {
  return getTransport().call("read_provider_token_usage", {
    providerKey,
    days,
  })
}

/** 订阅后端推送的单条 Provider 用量/余额更新事件（设置页刷新后状态栏秒同步）。 */
export async function subscribeProviderUsageUpdated(
  handler: (state: UsageState) => void
): Promise<UnsubscribeFn> {
  return getTransport().subscribe<UsageState>("provider-usage:updated", handler)
}

/** 订阅 Provider 档案配置变更事件（如切换「在状态栏显示用量」后触发重读）。 */
export async function subscribeProviderUsageChanged(
  handler: () => void
): Promise<UnsubscribeFn> {
  return getTransport().subscribe("provider-usage:changed", handler)
}
