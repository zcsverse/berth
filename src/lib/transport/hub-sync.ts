/**
 * Hub 轻量同步客户端 transport 封装与冲突/离线态处理辅助。
 *
 * 与后端 `berth-core/src/commands/hub_sync.rs` 及 `berth-mesh/src/sync_client.rs` 对齐：
 * - 所有调用均经 `getTransport()` 发出，绝不直接调用 `invoke` / `fetch`；
 * - 目录流与实时推送事件只含轻量元数据，正文按需读取并命中 `304 Not Modified`；
 * - 写入/删除透传乐观锁 `conflict`，离线时直接返回只读错误。
 */

import { getTransport, type UnsubscribeFn } from "./index"

/** Hub 轻量同步预置的常用轻资产命名空间。 */
export type KnownSyncKind =
  | "device_project"
  | "task"
  | "knowledge"
  | "provider"
  | "memory"
  | "expert"
  | "prompt"
  | "skill"

/**
 * Hub 轻量同步资源类型（向后兼容预置类型，并前瞻允许任意合法 `snake_case` 自定义命名空间）。
 */
export type SyncKind = KnownSyncKind | (string & {})

/** 轻量同步资源头（用于目录与实时变更推送，绝不含 `body`）。 */
export interface SyncItemHeader<TMeta = Record<string, unknown>> {
  kind: SyncKind
  id: string
  revision: number
  seq: number
  meta: TMeta
  updated_at: number
  updated_by: string
  deleted: boolean
}

/** 完整同步资源记录（仅按需读取返回，包含 `body`）。 */
export interface SyncItem<
  TBody = unknown,
  TMeta = Record<string, unknown>,
> extends SyncItemHeader<TMeta> {
  body: TBody
}

/** 乐观锁版本冲突详情。 */
export interface SyncConflict<TMeta = Record<string, unknown>> {
  current_rev: number
  current_meta: TMeta | null
  deleted: boolean
}

/** 客户端本地同步引擎状态快照（与 Rust `HubSyncStatus` camelCase 对齐）。 */
export interface HubSyncStatus {
  configured: boolean
  online: boolean
  readonly: boolean
  /** 设备凭据是否已被 Hub 吊销或失效（区别于普通网络中断）。 */
  unauthorized?: boolean
  lastSeq: number
  catalogCount: number
  cachedBodyCount: number
  cachedBodyBytes: number
  hubUrl: string | null
  nodeId: string | null
  lastError: string | null
  /** 不透明单调递增会话代次：任何切 Hub、退网或同地址换凭据均递增（R17）。 */
  sessionGeneration?: number
}

/**
 * 计算前端会话域唯一键（R17）：覆盖不透明 `sessionGeneration`，
 * 可精确区分同地址同节点更换凭据、切换 Hub、退网与撤权，绝不暴露凭据摘要。
 */
export function getHubSessionKey(status: HubSyncStatus | null): string {
  return `${status?.sessionGeneration ?? 0}\u0000${status?.hubUrl ?? ""}\u0000${status?.nodeId ?? ""}\u0000${status?.configured ? 1 : 0}\u0000${status?.unauthorized ? 1 : 0}`
}

/** 单条目录头按 `(revision, seq)` 单调合并，保留删除墓碑防旧事件复活（R06 / O03）。 */
export function mergeSyncHeaderMonotonic<TMeta>(
  prev: readonly SyncItemHeader<TMeta>[],
  incoming: SyncItemHeader<TMeta>
): SyncItemHeader<TMeta>[] {
  const existing = prev.find((item) => item.id === incoming.id)
  if (
    existing &&
    (incoming.revision < existing.revision ||
      (incoming.revision === existing.revision && incoming.seq < existing.seq))
  ) {
    return prev as SyncItemHeader<TMeta>[]
  }
  const rest = prev.filter((item) => item.id !== incoming.id)
  return [...rest, incoming]
}

/**
 * 合并目录快照与当前本地目录（O03 / R17）：
 * - 切域（`sameSession === false`）时直接替换，彻底清空旧域残留；
 * - 同域时逐条按 `(revision, seq)` 单调合并，防止慢快照抹去已收到的实时推送或写回执。
 */
export function mergeCatalogSnapshotMonotonic<TMeta>(
  prev: readonly SyncItemHeader<TMeta>[],
  incoming: readonly SyncItemHeader<TMeta>[],
  sameSession: boolean
): SyncItemHeader<TMeta>[] {
  if (!sameSession) {
    return [...incoming]
  }
  const byId = new Map<string, SyncItemHeader<TMeta>>()
  for (const item of incoming) {
    byId.set(item.id, item)
  }
  for (const existing of prev) {
    const snap = byId.get(existing.id)
    if (!snap) {
      // 若 prev 中是刚收到的更新或删除墓碑，保留它以免慢快照回退。
      byId.set(existing.id, existing)
      continue
    }
    if (
      existing.revision > snap.revision ||
      (existing.revision === snap.revision && existing.seq > snap.seq)
    ) {
      byId.set(existing.id, existing)
    }
  }
  return Array.from(byId.values())
}

/** 按需读取单条资源的结果（与 Rust `HubSyncReadResult` 对齐）。 */
export interface HubSyncReadResult<
  TBody = unknown,
  TMeta = Record<string, unknown>,
> {
  item: SyncItem<TBody, TMeta> | null
  fromCache: boolean
  notModified: boolean
}

/** 乐观锁写入/删除结果（与 Rust `HubSyncWriteResult` tagged enum 对齐）。 */
export type HubSyncWriteResult<TMeta = Record<string, unknown>> =
  | {
      status: "applied"
      header: SyncItemHeader<TMeta>
    }
  | {
      status: "conflict"
      conflict: SyncConflict<TMeta>
    }

/** 目录增量追平完成事件载荷。 */
export interface HubSyncCatalogSyncedPayload {
  latestSeq: number
  count: number
}

/** 后端 `HubSyncCommandError` 机器可读错误码。 */
export type HubSyncErrorCode =
  | "not_configured"
  | "unauthorized"
  | "offline_readonly"
  | "offline_cache_miss"
  | "hub_error"

/** 解析后的 Hub 同步结构化错误。 */
export interface ParsedHubSyncError {
  code: HubSyncErrorCode
  message: string
}

/** `device_project` 轻量目录元数据（绝不含源码、文件树或终端内容）。 */
export interface DeviceProjectMeta {
  name: string
  nodeId: string
  deviceName: string
  gitRemote?: string | null
  spaceName?: string | null
  isMain?: boolean | null
  pinned?: boolean | null
  updatedAt: number
}

/** `device_project` 按需读取的正文载荷（节点内稳定目录路径引用与可选工作区元信息）。 */
export interface DeviceProjectBody {
  path: string
  folderId?: number | null
  projectId?: number | null
  branch?: string | null
}

/** `provider` 轻量目录元数据（严禁包含任何密钥、token 或认证头）。 */
export interface SharedProviderMeta {
  name: string
  providerType: string
  baseUrl?: string | null
  models: string[]
  enabled: boolean
  updatedAt: number
}

/** 同步并解密应用到本机后的脱敏回执（绝不含明文 `apiKey`）。 */
export interface AppliedSharedProvider {
  localProviderId: number
  sharedId: string
  name: string
  baseUrl: string | null
  fromCache: boolean
  notModified: boolean
}

/** 轻量变更推送事件名。 */
export const HUB_SYNC_CHANGE_EVENT = "hub-sync://change"

/** 增量追平完成事件名。 */
export const HUB_SYNC_CATALOG_SYNCED_EVENT = "hub-sync://catalog-synced"

/** 连接与只读状态变化事件名。 */
export const HUB_SYNC_STATUS_EVENT = "hub-sync://status"

/** 查询当前 Hub 轻量同步引擎状态（单机未配置时返回 `configured: false`）。 */
export async function hubSyncStatus(): Promise<HubSyncStatus> {
  return getTransport().call<HubSyncStatus>("hub_sync_status")
}

/** 列出本地已同步的轻量目录条目（不含正文，离线可用）。 */
export async function hubSyncList<TMeta = Record<string, unknown>>(
  kind?: SyncKind
): Promise<SyncItemHeader<TMeta>[]> {
  return getTransport().call<SyncItemHeader<TMeta>[]>("hub_sync_list", {
    kind: kind ?? null,
  })
}

/** 按需读取单条资源完整正文（在线走 `304 Not Modified`，离线回退本地有界 LRU 缓存）。 */
export async function hubSyncGetItem<
  TBody = unknown,
  TMeta = Record<string, unknown>,
>(kind: SyncKind, id: string): Promise<HubSyncReadResult<TBody, TMeta>> {
  return getTransport().call<HubSyncReadResult<TBody, TMeta>>(
    "hub_sync_get_item",
    { kind, id }
  )
}

/** 乐观锁新建或更新单条资源（直写 Hub，透传 `conflict`，离线拒绝写入）。 */
export async function hubSyncPutItem<TMeta = Record<string, unknown>>(params: {
  kind: SyncKind
  id: string
  baseRev: number
  meta: TMeta
  body: unknown
}): Promise<HubSyncWriteResult<TMeta>> {
  return getTransport().call<HubSyncWriteResult<TMeta>>("hub_sync_put_item", {
    kind: params.kind,
    id: params.id,
    baseRev: params.baseRev,
    meta: params.meta,
    body: params.body,
  })
}

/** 乐观锁软删除单条资源（直写 Hub，透传 `conflict`，离线拒绝删除）。 */
export async function hubSyncDeleteItem<
  TMeta = Record<string, unknown>,
>(params: {
  kind: SyncKind
  id: string
  baseRev: number
}): Promise<HubSyncWriteResult<TMeta>> {
  return getTransport().call<HubSyncWriteResult<TMeta>>(
    "hub_sync_delete_item",
    {
      kind: params.kind,
      id: params.id,
      baseRev: params.baseRev,
    }
  )
}

/** 手动触发重读入网凭据并执行一次按 `lastSeq` 的增量追平。 */
export async function hubSyncRefresh(): Promise<HubSyncStatus> {
  return getTransport().call<HubSyncStatus>("hub_sync_refresh")
}

/** 查询本机显式勾选共享到 Hub 的目录 ID 列表。 */
export async function hubSyncListSharedFolders(): Promise<number[]> {
  return getTransport().call<number[]>("hub_sync_list_shared_folders")
}

/** 显式设置单个本机项目是否共享到 Hub（勾选即同步，取消即远端软删除，不动本地目录）。 */
export async function hubSyncSetFolderShared(
  folderId: number,
  shared: boolean
): Promise<number[]> {
  return getTransport().call<number[]>("hub_sync_set_folder_shared", {
    folderId,
    shared,
  })
}

/** 将本机模型服务商配置以 AEAD 加密信封发布（新建）或显式按 `sharedId + baseRev` 更新到 Hub。 */
export async function hubSyncPublishProvider(params: {
  providerId: number
  passphrase: string
  sharedId?: string | null
  baseRev?: number | null
  providerType?: string | null
  models?: string[] | null
  enabled?: boolean | null
}): Promise<HubSyncWriteResult<SharedProviderMeta>> {
  return getTransport().call<HubSyncWriteResult<SharedProviderMeta>>(
    "hub_sync_publish_provider",
    {
      providerId: params.providerId,
      passphrase: params.passphrase,
      sharedId: params.sharedId ?? null,
      baseRev: params.baseRev ?? null,
      providerType: params.providerType ?? null,
      models: params.models ?? null,
      enabled: params.enabled ?? null,
    }
  )
}

/** 按需拉取加密服务商信封、在后端解密并写入本机服务商配置与密钥存储（各设备直连模型厂商）。 */
export async function hubSyncApplyProvider(params: {
  id: string
  passphrase: string
  localProviderId?: number | null
}): Promise<AppliedSharedProvider> {
  return getTransport().call<AppliedSharedProvider>("hub_sync_apply_provider", {
    id: params.id,
    passphrase: params.passphrase,
    localProviderId: params.localProviderId ?? null,
  })
}

/** 从 Hub 软删除共享服务商条目（绝不删除本机已导入的服务商档案或密钥）。 */
export async function hubSyncDeleteProvider(
  id: string,
  baseRev?: number
): Promise<HubSyncWriteResult<SharedProviderMeta>> {
  return getTransport().call<HubSyncWriteResult<SharedProviderMeta>>(
    "hub_sync_delete_provider",
    { id, baseRev: baseRev ?? null }
  )
}

/** 订阅单条轻量变更推送（仅含头信息，绝不含正文）。 */
export async function subscribeHubSyncChanges<TMeta = Record<string, unknown>>(
  handler: (header: SyncItemHeader<TMeta>) => void
): Promise<UnsubscribeFn> {
  return getTransport().subscribe<SyncItemHeader<TMeta>>(
    HUB_SYNC_CHANGE_EVENT,
    handler
  )
}

/** 订阅增量追平或快照同步完成事件。 */
export async function subscribeHubSyncCatalogSynced(
  handler: (payload: HubSyncCatalogSyncedPayload) => void
): Promise<UnsubscribeFn> {
  return getTransport().subscribe<HubSyncCatalogSyncedPayload>(
    HUB_SYNC_CATALOG_SYNCED_EVENT,
    handler
  )
}

/** 订阅同步在线/离线只读状态变化事件。 */
export async function subscribeHubSyncStatus(
  handler: (status: HubSyncStatus) => void
): Promise<UnsubscribeFn> {
  return getTransport().subscribe<HubSyncStatus>(HUB_SYNC_STATUS_EVENT, handler)
}

// ─── 冲突与离线态处理辅助 ────────────────────────────────────────────────

/** 类型守卫：判断写入/删除结果是否为乐观锁冲突。 */
export function isHubSyncConflict<TMeta = Record<string, unknown>>(
  result: HubSyncWriteResult<TMeta>
): result is { status: "conflict"; conflict: SyncConflict<TMeta> } {
  return result.status === "conflict"
}

/** 判断当前状态是否允许发起在线写操作（未配置或离线只读均返回 `false`）。 */
export function canWriteHubSync(
  status: HubSyncStatus | null | undefined
): boolean {
  return Boolean(
    status &&
    status.configured &&
    status.online &&
    !status.readonly &&
    !status.unauthorized
  )
}

const VALID_ERROR_CODES = new Set<string>([
  "not_configured",
  "unauthorized",
  "offline_readonly",
  "offline_cache_miss",
  "hub_error",
])

/**
 * 解析后端命令抛出的 Hub 同步错误（兼容 Tauri 结构化对象与 JSON 字符串错误）。
 */
export function parseHubSyncError(error: unknown): ParsedHubSyncError | null {
  if (!error) return null
  if (typeof error === "object") {
    const record = error as Record<string, unknown>
    if (
      typeof record.code === "string" &&
      VALID_ERROR_CODES.has(record.code) &&
      typeof record.message === "string"
    ) {
      return {
        code: record.code as HubSyncErrorCode,
        message: record.message,
      }
    }
    if (error instanceof Error) {
      return parseHubSyncErrorFromText(error.message)
    }
  }
  if (typeof error === "string") {
    return parseHubSyncErrorFromText(error)
  }
  return null
}

function parseHubSyncErrorFromText(text: string): ParsedHubSyncError | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.code === "string" &&
      VALID_ERROR_CODES.has(parsed.code) &&
      typeof parsed.message === "string"
    ) {
      return {
        code: parsed.code as HubSyncErrorCode,
        message: parsed.message,
      }
    }
  } catch {
    // 非 JSON 文本继续返回 null。
  }
  return null
}

/** 判断错误是否因 Hub 离线只读或离线未命中缓存导致。 */
export function isHubSyncOfflineError(error: unknown): boolean {
  const parsed = parseHubSyncError(error)
  return (
    parsed?.code === "offline_readonly" || parsed?.code === "offline_cache_miss"
  )
}

/** 本机专家 / 提示词 / Skills 轻量摘要快照。 */
export type HubAssetKind = "expert" | "prompt" | "skill"

export interface LocalExpertAsset {
  id: string
  name: string
  prompt: string | null
  skills: string[]
}

export interface LocalPromptAsset {
  id: string
  sizeBytes: number
}

export interface LocalSkillAsset {
  id: string
  description: string | null
  fileCount: number
}

export interface LocalHubAssetsSnapshot {
  experts: LocalExpertAsset[]
  prompts: LocalPromptAsset[]
  skills: LocalSkillAsset[]
}

export interface PublishHubAssetResult {
  writeResult: HubSyncWriteResult
  bundledSkillsPublished: string[]
  bundledSkillsSkipped: string[]
}

export interface ApplyHubAssetResult {
  assetKind: HubAssetKind
  id: string
  writtenFiles: string[]
  appliedSkills: string[]
  skippedSkills: string[]
}

/** 扫描本机专家、提示词与 Skills 轻量摘要。 */
export async function hubSyncListLocalAssets(): Promise<LocalHubAssetsSnapshot> {
  return getTransport().call<LocalHubAssetsSnapshot>(
    "hub_sync_list_local_assets"
  )
}

/** 发布本机专家（含其提示词及可选关联 Skills）、独立提示词或 Skill 到 Hub。 */
export async function hubSyncPublishAsset(params: {
  assetKind: HubAssetKind
  id: string
  baseRev?: number
  includeSkills?: boolean
}): Promise<PublishHubAssetResult> {
  return getTransport().call<PublishHubAssetResult>("hub_sync_publish_asset", {
    asset_kind: params.assetKind,
    id: params.id,
    base_rev: params.baseRev ?? null,
    include_skills: params.includeSkills ?? true,
  })
}

/** 从 Hub 拉取共享专家（含提示词及可选关联 Skills）、提示词或 Skill 并落盘到本机。 */
export async function hubSyncApplyAsset(params: {
  assetKind: HubAssetKind
  id: string
  includeSkills?: boolean
}): Promise<ApplyHubAssetResult> {
  return getTransport().call<ApplyHubAssetResult>("hub_sync_apply_asset", {
    asset_kind: params.assetKind,
    id: params.id,
    include_skills: params.includeSkills ?? true,
  })
}

/** 判断错误是否因单机未配置 Hub 导致。 */
export function isHubSyncNotConfiguredError(error: unknown): boolean {
  return parseHubSyncError(error)?.code === "not_configured"
}
