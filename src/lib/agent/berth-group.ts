/**
 * 全局专家对话与专家运行配置：时间线、成员、收发消息（进程内，不属于任何项目）。
 */
import {
  runtimeBridgeOperation,
  type RuntimeBridgeResponse,
} from "@/lib/runtime-bridge"

/** 执行过程的一行（会话日志与 Berth 的过程同形）：报错标红，思考弱化。 */
export interface GroupLogLine {
  /** 工具调用自己的标题。 */
  text: string
  /** ACP 的工具类型（`read` / `edit` / `execute`…）；没报为空。 */
  kind?: string
  /** 涉及的文件，相对工作目录。 */
  path?: string
  error?: boolean
  /** 发生在回答文字的哪个位置；旧对话没有。 */
  at?: number
  /** 这一步用了多久。 */
  ms?: number
  /** 输出的末尾一段。 */
  output?: string
  /** 改动片段：每行以空格 / `+` / `-` 开头，不相邻的段落之间是 `@@`。 */
  diff?: string
  added?: number
  removed?: number
  /** 还在跑（只在进行中的一轮里有）。 */
  running?: boolean
}

/** 成员正在回答的提问与到目前的执行过程。 */
export interface BerthLiveLog {
  ask: number
  lines: GroupLogLine[]
  /** 到目前的回答文字。 */
  text?: string
}

/** Berth 一轮的用量：调用次数、输入 / 输出 / 缓存命中 token 总数、最后一次调用的输入（上下文大小）。 */
export interface BerthUsage {
  calls: number
  input: number
  output: number
  cached: number
  context: number
}

/** 群账本里的一条事件。 */
export interface GroupEvent {
  schema_version: number
  seq: number
  timestamp_ms: number
  kind:
    | "created"
    | "joined"
    | "left"
    | "message"
    | "spec"
    | "system"
    | "renamed"
  author?: string
  to?: string
  reply_to?: number
  text?: string
  /** 收集器从 worker 会话取回的回复为 `transcript`。 */
  source?: string
  /** 收集器报告的 Agent 原生会话标识，不是承载 pane 的 termd session。 */
  session_id?: string | null
  notification?: string | null
  /** joined / left：成员的哪个终端（TargetBindingRef 编码）；汇报：出自哪个终端；消息：指定由哪个终端接。 */
  target_ref?: string
  /** 汇报：出自的 Agent。 */
  agent?: string
  /** joined：终端所在目录。 */
  cwd?: string | null
  /** commits / head：哪个 checkout（群内部键）。 */
  checkout?: string
  description?: string
  task?: string
  idempotency_key?: string
  /** message：worker 的变更申请。 */
  intent?: string
  /** spec：契约版本。 */
  rev?: number
  /** 汇报：回复正文前 800 字（全文在 `text`）、新提交（`<hash> <subject>`）与 diffstat。 */
  digest?: string
  commits?: string[]
  diffstat?: string
  /** Berth 的回答：这一轮的执行过程（没有会话可读，过程随回答存下）。 */
  steps?: GroupLogLine[]
  /** 这一轮用了多久。 */
  ms?: number
  /** Berth 的回答：这一轮的用量。 */
  usage?: BerthUsage
  /** 汇报：这一轮改了的文件（路径相对 `root`，根外的是绝对路径）。 */
  files?: {
    path: string
    status: "added" | "modified" | "deleted"
    /** 增删行数；算不出（二进制、不在 git 仓库里改的旧文件）时缺省。 */
    added?: number | null
    removed?: number | null
  }[]
  root?: string
  /** left：离群原因（`pane_closed` / `left_worktree` / `agent_exited`）。 */
  reason?: string
  /** system：`started` 等；开工事件带分支、base、worktree。 */
  event?: string
  /** system `permission`：ACP 成员的审批请求可选的应答；`permission_reply` 的 `option` 是选中的 id。 */
  options?: { id: string; name: string; kind: string }[]
  /** system `permission`：工具调用的原始参数（Agent 给什么显示什么）。 */
  input?: unknown
  option?: string | null
  branch?: string
  base?: string
  worktree?: string
  resumed?: boolean
  /** system `finished`：是否放弃收尾、分支是否删除、分支最后的提交（删除后据此找回）。 */
  abandoned?: boolean
  branchDeleted?: boolean
  commit?: string | null
  /** system `commits` / `head` / `merged`：群目录的 git 动作（后台进程记录）。 */
  head?: string
  /** commits：合并进来的分支（合并提交或快进到别的群分支）。 */
  merged?: string | null
  /** commits：旧 HEAD 不在新历史里（rebase / amend）。 */
  rewritten?: boolean
  /** head：切换分支前的分支；同一分支上回退为 null。 */
  from_branch?: string | null
  /** merged：来源分支已合并进的分支。 */
  into?: string
}

/** 群主（用户）的固定作者名，与 berth-project-core `group::USER` 一致。 */
export const GROUP_USER = "user"

/** 成员（专家）的一个终端。 */
export interface GroupBody {
  target_ref: string
  agent: string | null
  /** 现在用的模型；没指定为 null。`group.read` 才有。 */
  model?: string | null
  cwd: string | null
  collect: boolean
  derived: boolean
  joined_seq: number
  joined_at: number | null
  /** 绑定的 Agent 会话（收集器确认的或最近汇报带的）；`group.read` 才有。 */
  sessionId?: string | null
}

/** 来过群的成员（`group::roster`）：一个专家，可同时有几个终端；`leftAt` 为离群时间，在群为 null。 */
export interface GroupMember {
  name: string
  /** 在群的终端；离群的成员保留离群前最后的终端。 */
  bodies: GroupBody[]
  joined_seq: number
  joined_at: number | null
  leftAt: number | null
  /** 专家的显示名（`experts/<id>.json` 的 `name`）；`group.read` 才有，专家文件不在为 null。 */
  expertName?: string | null
  /** 正在回答（带 `log`）。 */
  busy?: boolean
  log?: BerthLiveLog | null
  /** ACP 成员的会话交给了终端：那个终端的 id（交接了还没开好终端时为 ""）；在群里为 null。 */
  handedTo?: string | null
}

/** 成员最近入群的终端跑的 Agent。 */
function memberAgent(member: Pick<GroupMember, "bodies">) {
  return member.bodies[member.bodies.length - 1]?.agent ?? null
}

/** 成员在群里显示的名字：专家名优先；旧账本里名字是终端编号的显示为 `Agent#编号`，与 `@` 解析兼容。 */
export function memberLabel(
  member: Pick<GroupMember, "name"> & {
    agent?: string | null
    bodies?: GroupBody[]
    expertName?: string | null
  }
) {
  if (member.expertName) return member.expertName
  const agent =
    member.agent ??
    (member.bodies ? memberAgent(member as Pick<GroupMember, "bodies">) : null)
  return agent && /^\d+$/.test(member.name)
    ? `${agent}#${member.name}`
    : member.name
}

/** 发给成员的消息：已投进它的 pane / 它在群但还没投到 / 它已离群（不会再投）。 */
export type DeliveryState = "delivered" | "queued" | "undelivered"

export interface GroupRead {
  env?: { branch: string; baseBranch: string; worktree: string } | null
  /** 群的内部键；当前目录还没有群时为 null。 */
  name: string | null
  events: GroupEvent[]
  nextAfter: number
  /** 这页之前还有更早的事件（往上翻带 `before` = 这页第一条的 seq）。 */
  more?: boolean
  members: GroupMember[]
  /** seq → 送达状态。 */
  delivery: Record<string, DeliveryState>
}

export function mergeGroupEvents(
  current: GroupEvent[],
  incoming: GroupEvent[]
): GroupEvent[] {
  const bySeq = new Map<number, GroupEvent>()
  for (const event of current) bySeq.set(event.seq, event)
  for (const event of incoming) bySeq.set(event.seq, event)
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq)
}

/** 启动记录：launch 时宿主与 launch.js 记下的 Agent、专家、服务商、Berth 说明长度与启动计划。 */
export interface LaunchRecord {
  agent: string
  startedAt: number
  cwd: string
  inputs: Record<string, unknown>
  expert: {
    id: string
    name: string
    promptFile: string | null
    skills: string[]
    mcp: string[]
  } | null
  provider: { name: string; model: string | null } | null
  /** launch.js 声明的启动计划（skills / 扩展 / MCP 等，键由各 Agent 决定）；没声明为 null。 */
  plan: Record<string, unknown> | null
}

/** 启动清单（宿主写到 `$BERTH_HOME/run/launches`）：提供了什么资产、插件报告了什么、哪些没人报告。 */
export interface LaunchManifest {
  id: string
  agent: string
  target: string | null
  startedAt: number
  cwd: string
  inputs: Record<string, unknown>
  expert: { id: string; name: string } | null
  provider: { name: string; model: string | null } | null
  prompt: { file: string | null; hash: string | null; text: string } | null
  declared: { kind: string; id: string; path: string }[]
  report: {
    kind: string
    id: string
    status: string
    reason?: string
    source?: string
  }[]
  unhandled: { kind: string; id: string }[]
  plan: Record<string, unknown> | null
}

/**
 * 这个终端最近一次启动的清单；不是 Berth 启动的 Agent 为 null。
 * `device`：终端所在设备，清单记在那台的 `$BERTH_HOME` 里。
 */
export async function readLaunchManifest(target: string, device: number) {
  const response = await runtimeBridgeOperation<LaunchManifest | null>({
    method: "expert.launch",
    params: { target },
    device,
  })
  if (!response.ok) throw new Error(response.error.message)
  return response.result
}

/** 插件 inspect 钩子的结果；`implemented` 为假是插件没实现，界面显示「未验证」。 */
export interface LaunchInspection {
  implemented: boolean
  items: LaunchManifest["report"]
}

/** 对这个终端最近一次启动运行 inspect 钩子（在终端所在设备上），核对声明与实际。 */
export async function inspectLaunch(target: string, device: number) {
  const response = await runtimeBridgeOperation<LaunchInspection>({
    method: "expert.inspect",
    params: { target },
    device,
  })
  if (!response.ok) throw new Error(response.error.message)
  return response.result
}

/** 还没应答、那一轮也还没结束的审批请求。 */
export function pendingPermissions(events: readonly GroupEvent[]) {
  const answered = new Set<number>()
  const ended = new Set<string>()
  for (const event of events) {
    if (event.event === "permission_reply" && event.reply_to != null)
      answered.add(event.reply_to)
    if (event.author && event.reply_to != null && event.event !== "permission")
      ended.add(`${event.author}:${event.reply_to}`)
  }
  return events.filter(
    (event) =>
      event.event === "permission" &&
      !answered.has(event.seq) &&
      !ended.has(`${event.author}:${event.reply_to}`)
  )
}

/** 一条还在等用户应答的审批（`group.list` `asks`）。 */
export interface PendingAsk {
  group: string
  seq: number
  member: string
  text: string | null
}

// ─── 全局专家运行配置、本机覆盖、设备与逻辑目录目标 ────────────────────────

/** 跨设备逻辑目录目标（与后端 `WorkspaceTarget` 一致）。 */
export type WorkspaceTarget =
  | { kind: "globalDefault" }
  | { kind: "project"; name: string; gitRemote?: string | null }
  | { kind: "localPath"; path: string }

/** 专家运行配置（本机覆盖 > 全局默认）。 */
export interface ExpertRuntimeConfig {
  agent: string
  inputs?: Record<string, string | boolean>
  provider?: number | string | null
  model?: string | null
  defaultTarget?: WorkspaceTarget | null
}

/** 专家运行配置生效来源。 */
export type ExpertRuntimeSource = "local" | "global" | null

/** `expert.runtimeList` 单条专家运行配置摘要。 */
export interface ExpertRuntimeEntry {
  id: string
  name: string
  /** 图标（见 `expert-avatar.tsx`），宿主不解释。 */
  avatar?: unknown
  /** 实际用的：自己没配 Agent 时是这台设备的默认。 */
  config: ExpertRuntimeConfig | null
  source: ExpertRuntimeSource
  globalConfig: ExpertRuntimeConfig | null
  localOverride: ExpertRuntimeConfig | null
}

/** `expert.globalDefaultDirGet/Set` 响应。 */
export interface GlobalDefaultDirResult {
  configured: string | null
  resolved: string
}

/** `expert.devices` 中的单台设备信息。 */
export interface ExpertDeviceInfo {
  id: string
  name: string
  isLocal: boolean
  online: boolean
}

/** `expert.devices` 响应。 */
export interface ExpertDevicesResult {
  localDeviceId: string
  localDeviceName: string
  devices: ExpertDeviceInfo[]
}

/** 「这台设备的默认 Agent」的专家键，`saveExpertRuntime` 配 `scope: "local"` 用。 */
export const DEFAULT_EXPERT = "*"

/** 列出全部专家及其运行配置，以及这台设备的默认 Agent。 */
export function listExpertRuntimes() {
  return runtimeBridgeOperation<{
    experts: ExpertRuntimeEntry[]
    default: ExpertRuntimeConfig
  }>({
    method: "expert.runtimeList",
    params: {},
  })
}

/** 保存指定作用域的专家运行配置。 */
export function saveExpertRuntime(params: {
  expert: string
  scope: "global" | "local"
  agent?: string
  inputs?: Record<string, string | boolean>
  provider?: number | string | null
  model?: string | null
  defaultTarget?: WorkspaceTarget | null
}) {
  return runtimeBridgeOperation<ExpertRuntimeEntry>({
    method: "expert.runtimeSave",
    params: {
      expert: params.expert,
      scope: params.scope,
      ...(params.agent !== undefined ? { agent: params.agent } : {}),
      ...(params.inputs !== undefined ? { inputs: params.inputs } : {}),
      ...(params.provider !== undefined ? { provider: params.provider } : {}),
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(params.defaultTarget !== undefined
        ? { defaultTarget: params.defaultTarget }
        : {}),
    },
  })
}

/** 一键清除专家本机覆盖，回退到全局默认配置。 */
export function clearExpertLocalOverride(expert: string) {
  return runtimeBridgeOperation<{ cleared: boolean }>({
    method: "expert.runtimeClearLocal",
    params: { expert },
  })
}

/** 读取本机全局默认运行目录配置与实际解析路径。 */
export function getGlobalDefaultDir() {
  return runtimeBridgeOperation<GlobalDefaultDirResult>({
    method: "expert.globalDefaultDirGet",
    params: {},
  })
}

/** 设置本机全局默认运行目录（传 null 或空字符串回退 `$HOME`）。 */
export function setGlobalDefaultDir(dir: string | null) {
  return runtimeBridgeOperation<GlobalDefaultDirResult>({
    method: "expert.globalDefaultDirSet",
    params: { dir },
  })
}

/** 获取本机及已配对设备列表（供定时待办选择执行设备）。 */
export function listExpertDevices() {
  return runtimeBridgeOperation<ExpertDevicesResult>({
    method: "expert.devices",
    params: {},
  })
}

// ─── 全局对话线程（ACP Threads，无项目依赖） ────────────────────────────────

/** 全局对话线程运行状态。 */
export type GlobalThreadStatus = "running" | "permission" | "error" | "idle"

/** `group.threads` 返回的全局线程摘要。 */
export interface GlobalThreadSummary {
  name: string
  title: string | null
  cwd: string | null
  members: string[]
  expert: string | null
  status: GlobalThreadStatus
  updatedAt: number | null
  lastText: string | null
}

/** 从线程键 `expert-<id>-<short>` 解析专家 id；不是这种格式为 null。 */
export function expertIdFromThreadName(threadName: string): string | null {
  return /^expert-(.+)-[^-]+$/.exec(threadName)?.[1] ?? null
}

/** 一条对话属于哪位专家；群组为 null。群里只有一位成员时后端也会给出 `expert`，按键名区分。 */
export function threadExpertId(
  thread: Pick<GlobalThreadSummary, "name" | "members" | "expert">
): string | null {
  const id = expertIdFromThreadName(thread.name)
  if (id) return id
  if (thread.name.startsWith("group-") || thread.members.length > 1) return null
  return thread.expert
}

function callGlobal<T>(
  method: string,
  params: Record<string, unknown> = {}
): Promise<RuntimeBridgeResponse<T>> {
  return runtimeBridgeOperation<T>({
    method,
    params: { scope: "global", ...params },
  })
}

/** 列出所有全局对话线程（按最近活跃排序）。 */
export function listGlobalThreads() {
  return callGlobal<{ threads: GlobalThreadSummary[] }>("group.threads")
}

/** 创建一条全局对话线程。 */
export function createGlobalThread(
  name: string,
  title?: string,
  cwd?: string | null
) {
  return callGlobal<GlobalThreadSummary>("group.create", {
    name,
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
  })
}

/** 重命名全局对话线程。 */
export function renameGlobalThread(name: string, title?: string) {
  return callGlobal<{ renamed: boolean }>("group.rename", {
    name,
    ...(title !== undefined ? { title } : {}),
  })
}

/** 删除全局对话线程。 */
export function deleteGlobalThread(name: string) {
  return callGlobal<{ deleted: boolean }>("group.delete", { name })
}

/** 热切换全局线程运行目录（保留账本，按 `sessionsByCwd` 自动恢复或新开会话）。 */
export function setGlobalThreadCwd(name: string, cwd: string | null) {
  return callGlobal<{ cwd: string | null }>("group.settings", { name, cwd })
}

/** 读取全局对话线程事件流与成员状态。 */
export function readGlobalThread(
  name: string,
  after = 0,
  page?: { before: number; limit: number }
) {
  return callGlobal<GroupRead>("group.read", {
    name,
    after,
    ...page,
  })
}

/** 向全局对话线程发送用户消息。 */
export function postGlobalThread(
  name: string,
  text: string,
  options?: {
    /** 收件人；多人时每人一条，幂等键是 `<idempotencyKey>:<收件人>`。 */
    to?: string | string[]
    replyTo?: number
    idempotencyKey?: string
  }
) {
  return callGlobal<GroupEvent>("group.post", {
    name,
    author: GROUP_USER,
    text,
    ...(options?.to ? { to: options.to } : {}),
    ...(options?.replyTo != null ? { replyTo: options.replyTo } : {}),
    ...(options?.idempotencyKey
      ? { idempotencyKey: options.idempotencyKey }
      : {}),
  })
}

/** 应答全局线程内 ACP 权限审批请求（`option` 为 null 表示拒绝/取消）。 */
export function approveGlobalPermission(
  name: string,
  request: number,
  option?: string | null
) {
  return callGlobal<GroupEvent>("group.approve", {
    name,
    request,
    option: option ?? null,
  })
}

/** 控制全局线程内 ACP 成员：`join` 让专家入群 / `stop` 停止本轮 / `new` 新开会话 / `leave` 移除。 */
export function controlGlobalMember(
  name: string,
  member: string,
  action: "join" | "stop" | "new" | "leave"
) {
  return callGlobal<GroupEvent>("group.member.control", {
    name,
    member,
    action,
  })
}

/** 在线修改全局线程内成员的 Agent / 服务商 / 模型设置。 */
export function setGlobalMemberSettings(
  name: string,
  member: string,
  settings: {
    agent: string
    inputs?: Record<string, string | boolean>
    provider?: number | string | null
    model?: string | null
  }
) {
  return callGlobal<{ ok?: boolean }>("group.member.settings", {
    name,
    member,
    ...settings,
  })
}

/** 查询全局线程待审批列表。 */
export function listGlobalAsks() {
  return callGlobal<{ asks: PendingAsk[] }>("group.list", { asks: true })
}
