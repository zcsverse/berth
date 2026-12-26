import {
  findAgentProfile,
  profilesOn,
  useAgentProfilesStore,
} from "@/hooks/use-agent-profiles"
import { paneNumber } from "@/lib/terminal/terminal-handle"
import {
  paneDot,
  paneFolderId,
  type AgentPaneRow,
  type PaneDot,
  type SeenAttention,
} from "@/lib/terminal/agent-panes"
import { deviceOf } from "@/lib/transport/device"
import type { TerminalDescriptor } from "@/lib/types"
import type { RowSession } from "./sidebar-rows"

/** 侧栏一行会话：已打开的 tab，或 termd 里运行中、还没 tab 的终端。 */
export interface SidebarSession extends RowSession {
  title: string
  /** Agent 图标；普通终端为 null。 */
  agentType: string | null
  tabId: string | null
  /** 没有 tab 的终端：点击时据此打开。 */
  descriptor: TerminalDescriptor | null
  /** Agent 停下时的最近一条通知（悬停显示）。 */
  notification: string | null
}

/** 一行里几个会话汇总成一个状态：还没看过的优先于工作中的。 */
export function sessionsDot(sessions: readonly { dot: PaneDot }[]): PaneDot {
  if (sessions.some((session) => session.dot === "attention"))
    return "attention"
  return sessions.some((session) => session.dot) ? "working" : null
}

/**
 * 项目行下列出哪些会话：`all` 时全部；否则只列有动静的（工作中、待查看），其余是行尾的图标。
 */
export function splitSessions<S extends { dot: PaneDot }>(
  sessions: readonly S[],
  all: boolean
): { listed: readonly S[]; rest: readonly S[] } {
  if (all) return { listed: sessions, rest: [] }
  return {
    listed: sessions.filter((session) => session.dot),
    rest: sessions.filter((session) => !session.dot),
  }
}

/** tab 条目里会话用到的字段（对话与终端 tab）。 */
export interface SessionTab {
  id: string
  kind: string
  folderId: number | null
  title?: string
  agentType?: string | null
  terminalId?: string
}

function lastSegment(path: string | null | undefined): string {
  return path?.replace(/\/+$/, "").split("/").pop() ?? ""
}

/** Agent 在标题前加的动画符号（✳、盲文转圈等）：状态另有显示，去掉后标题也不再跟着闪。 */
function withoutSpinner(title: string | null | undefined): string {
  return title?.replace(/^[\s\u2800-\u28ff✢✳✶✻✽·*]+(?=\S)/u, "").trim() ?? ""
}

/** 没有主题时用「程序 + 终端编号」，同一程序开几个也分得清。 */
function numbered(program: string, descriptor: TerminalDescriptor): string {
  const number = paneNumber(descriptor.targetRef)
  return number == null ? program : `${program} ${number}`
}

/**
 * 会话标题：终端标题（Agent 会把会话主题写进去）→ tab 标题（自动起的「Agent · 项目」）→ 前台命令 → 所在目录末段。
 * ponytail: Agent 原生会话标题 / 第一条用户消息要终端 → 会话的绑定，目前只有群成员有，补上只读查询后接在最前。
 */
export function sessionTitle(
  tabTitle: string | null | undefined,
  descriptor: TerminalDescriptor | null
): string {
  const shell = lastSegment(descriptor?.shell)
  const command = descriptor?.foregroundCommand?.trim()
  const title = withoutSpinner(descriptor?.title)
  // 自动起的「程序 · 目录」：项目里的终端已挂在目录下，目录换成终端编号，同一程序开几个也分得清；
  // shell 里在跑命令就显示命令
  const [, program, dir] = /^(.+?) · (.+)$/.exec(title) ?? []
  if (
    program &&
    descriptor?.folderId != null &&
    [descriptor.cwd, descriptor.initialCwd].some((path) =>
      lastSegment(path).startsWith(dir)
    )
  ) {
    if (program === shell && command && command !== shell) return command
    return numbered(program, descriptor)
  }
  if (descriptor?.agentId) {
    const { agents } = profilesOn(
      useAgentProfilesStore.getState(),
      deviceOf(descriptor.terminalId)
    )
    const name = findAgentProfile(agents, descriptor.agentId)?.name
    // 新会话还没有主题，Agent 只写了自己的名字
    if (name && title === name) return numbered(name, descriptor)
    // 「Agent 名 · 主题」：图标已经说明是谁，只留主题，窄标签里才看得到不同的部分
    if (name && title.startsWith(`${name} · `))
      return title.slice(name.length + 3)
  }
  return (
    title ||
    withoutSpinner(tabTitle) ||
    (command && command !== shell ? command : "") ||
    lastSegment(descriptor?.cwd || descriptor?.initialCwd) ||
    "Terminal"
  )
}

/**
 * 全部会话，一行一个：终端以 termd 清单为准，按所在目录挂到最深的项目 / worktree；
 * 清单里还没有的 tab（首轮未到、对话 tab）按 tab 显示。项目已不在列表里的终端 `folderId` 为 null（未归属）。
 * `detachedDevice` 给出未归属终端所在的设备（从设备开的 SSH 终端等），默认本机 0；返回 null 的不列出
 * （对方 GUI 里不属于已显示项目的终端）。
 */
export function buildSidebarSessions(input: {
  tabs: readonly SessionTab[]
  /** termd 清单（agent panes 优先，带状态） */
  panes: readonly AgentPaneRow[]
  inventory: readonly TerminalDescriptor[]
  folders: readonly { id: number; path: string }[]
  seen: SeenAttention
  detachedDevice: (descriptor: TerminalDescriptor) => number | null
}): SidebarSession[] {
  const { tabs, panes, inventory, folders, seen, detachedDevice } = input
  const known = new Set(folders.map((folder) => folder.id))
  const rows = new Map<string, AgentPaneRow | null>()
  for (const row of panes) rows.set(row.descriptor.terminalId, row)
  for (const descriptor of inventory)
    if (!rows.has(descriptor.terminalId)) rows.set(descriptor.terminalId, null)
  const descriptors = new Map<string, TerminalDescriptor>()
  for (const row of panes)
    descriptors.set(row.descriptor.terminalId, row.descriptor)
  for (const descriptor of inventory)
    if (!descriptors.has(descriptor.terminalId))
      descriptors.set(descriptor.terminalId, descriptor)

  const sessions: SidebarSession[] = []
  const listed = new Set<string>()
  for (const [terminalId, descriptor] of descriptors) {
    if (descriptor.status !== "running") continue
    listed.add(terminalId)
    const tab = tabs.find(
      (item) => item.kind === "terminal" && item.terminalId === terminalId
    )
    // 自己的项目已不在列表里：未归属，不按 cwd 另找项目
    const folderId =
      descriptor.folderId != null && known.has(descriptor.folderId)
        ? paneFolderId(descriptor, folders)
        : null
    const device =
      folderId == null ? detachedDevice(descriptor) : deviceOf(folderId)
    if (device == null) continue
    const row = rows.get(terminalId)
    const notification =
      row?.state === "attention"
        ? (descriptor.agentSignal?.notification ?? null)
        : null
    sessions.push({
      id: tab?.id ?? `terminal:${terminalId}`,
      device,
      folderId,
      dot: row ? paneDot(row, seen) : null,
      title: sessionTitle(tab?.title, descriptor),
      agentType: descriptor.agentId ?? tab?.agentType ?? null,
      tabId: tab?.id ?? null,
      descriptor: tab ? null : descriptor,
      notification,
    })
  }
  for (const tab of tabs) {
    if (tab.kind !== "conversation" && tab.kind !== "terminal") continue
    if (tab.kind === "terminal" && listed.has(tab.terminalId ?? "")) continue
    const folderId =
      tab.folderId != null && known.has(tab.folderId) ? tab.folderId : null
    sessions.push({
      id: tab.id,
      // 清单里暂时没有的对方终端 tab（设备离线时保留的）按终端所在设备列
      device: deviceOf(folderId ?? tab.terminalId),
      folderId,
      dot: null,
      title:
        tab.title?.trim() ||
        (tab.kind === "terminal" ? "Terminal" : "Conversation"),
      agentType: tab.agentType || null,
      tabId: tab.id,
      descriptor: null,
      notification: null,
    })
  }
  return sessions
}

/**
 * 会话切换器的顺序：最近用过的在前（当前这个排在最后——要的是「上一个」），其后为还没看过 / 工作中的，
 * 再后为其余的。`recent` 为最近激活的 tab id，新的在前。
 */
export function switcherOrder<
  S extends { tabId: string | null; dot: RowSession["dot"] },
>(
  sessions: readonly S[],
  recent: readonly string[],
  activeTabId: string | null
): S[] {
  const rank = (session: S) => {
    if (session.tabId != null && session.tabId === activeTabId)
      return Number.MAX_SAFE_INTEGER
    const at = session.tabId == null ? -1 : recent.indexOf(session.tabId)
    if (at >= 0) return at
    return recent.length + (session.dot ? 0 : 1)
  }
  return [...sessions].sort((a, b) => rank(a) - rank(b))
}
