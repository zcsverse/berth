"use client"

import {
  createGlobalThread,
  expertIdFromThreadName,
  getGlobalDefaultDir,
  listGlobalThreads,
  threadExpertId,
  type WorkspaceTarget,
} from "@/lib/agent/berth-group"
import {
  buildExpertTabId,
  buildThreadTabId,
  EXPERT_CHAT_TAB_ID,
  type ExpertChatWorkspaceTab,
  type ExpertWorkspaceTab,
  type ThreadWorkspaceTab,
} from "@/lib/files/file-workspace-tab"
import { toast } from "@/lib/notify"
import { deviceOf } from "@/lib/transport/device"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { useExpertRuntimeStore } from "./expert-runtime-store"

/** 生成某位专家专属的新会话键（便于前端在首条消息发出前即识别会话归属）。 */
export function buildExpertThreadName(expertId: string): string {
  const shortId =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Date.now().toString(36)
  return `expert-${expertId}-${shortId}`
}

const base = (title: string) => ({
  folderId: null,
  lifetime: "global" as const,
  title,
  description: title,
  path: null,
  readonly: true as const,
  loading: false,
  saveState: "idle" as const,
  saveError: null,
})

/** 放进标签列表（同 id 的换掉）并激活。 */
function showTab(tab: ThreadWorkspaceTab | ExpertChatWorkspaceTab): void {
  const files = useWorkspaceFileStore.getState()
  if (files.fileTabs.some((item) => item.id === tab.id)) {
    files.setFileTabs((tabs) =>
      tabs.map((item) => (item.id === tab.id ? tab : item))
    )
  } else {
    files.insertFileTab(tab)
  }
  files.setActiveFileTabId(tab.id)
  useWorkspaceLayoutStore
    .getState()
    .selectWorkspaceTab({ kind: "file", id: tab.id, type: tab.kind })
}

/**
 * 打开一条对话。专家的在辅助面板那个唯一的对话标签里切过去（面板收起时展开）；
 * 群组的在阅读区，每个群一个标签。
 */
export function openThreadTab(
  threadName: string,
  title?: string | null,
  expertId?: string | null
): void {
  const expert = expertId ?? expertIdFromThreadName(threadName)
  if (!expert) {
    showTab({
      ...base(title?.trim() || threadName),
      id: buildThreadTabId(threadName),
      kind: "thread",
      threadName,
    })
    return
  }
  const entry = useExpertRuntimeStore
    .getState()
    .globalEntries.find((item) => item.id === expert)
  showTab({
    ...base(entry?.name || expert),
    id: EXPERT_CHAT_TAB_ID,
    kind: "expert-chat",
    threadName,
    expertId: expert,
  })
  // 用户可能把它拖到了阅读区，那就不动辅助面板
  if (useWorkspaceLayoutStore.getState().activePane === "conversation") {
    useAppUiStore.getState().setAuxPanelOpen(true)
  }
}

/** 本机当前项目的目录；没有项目、或项目在别的设备上（对话跑在本机）为 null。 */
function currentProjectDir(): string | null {
  const { activeFolderId, allFolders } = useAppWorkspaceStore.getState()
  if (activeFolderId == null || deviceOf(activeFolderId) !== 0) return null
  const folder = allFolders.find((item) => item.id === activeFolderId)
  return folder && folder.kind !== "chat" && folder.id > 0 ? folder.path : null
}

/** 配置里写死的目录；主目录与本机没有的项目为 null。 */
function fixedDir(target: WorkspaceTarget | null | undefined): string | null {
  if (target?.kind === "localPath") return target.path || null
  if (target?.kind !== "project") return null
  return (
    useAppWorkspaceStore
      .getState()
      .allFolders.find(
        (item) =>
          item.kind !== "chat" && item.id > 0 && item.name === target.name
      )?.path ?? null
  )
}

/**
 * 给专家开一条新对话并打开。目录：专家自己设的 > 这台设备默认的 > 当前项目 > 主目录。
 * 同一目录里已经有一条没说过话的就用它，不攒空对话。
 */
export async function startExpertThread(expertId: string): Promise<void> {
  const { globalEntries, defaultConfig } = useExpertRuntimeStore.getState()
  const entry = globalEntries.find((item) => item.id === expertId)
  let cwd =
    fixedDir(entry?.config?.defaultTarget) ??
    ((entry?.config?.defaultTarget ?? defaultConfig?.defaultTarget)?.kind ===
    "globalDefault"
      ? null
      : currentProjectDir())
  if (!cwd) {
    const home = await getGlobalDefaultDir()
    if (home.ok) cwd = home.result.resolved
  }
  const listed = await listGlobalThreads()
  const blank = listed.ok
    ? listed.result.threads.find(
        (item) =>
          threadExpertId(item) === expertId &&
          item.updatedAt == null &&
          item.cwd === cwd
      )
    : undefined
  if (blank) {
    openThreadTab(blank.name, blank.title, expertId)
    return
  }
  const title = entry?.name || expertId
  const created = await createGlobalThread(
    buildExpertThreadName(expertId),
    title,
    cwd
  )
  if (!created.ok) {
    toast.error(created.error.message)
    return
  }
  openThreadTab(created.result.name, title, expertId)
}

/** 群改名后同步它的标签；专家对话的标签显示专家名，不随会话标题变。 */
export function updateThreadTabTitle(threadName: string, title: string): void {
  const trimmed = title.trim()
  if (!trimmed) return
  const tabId = buildThreadTabId(threadName)
  useWorkspaceFileStore
    .getState()
    .setFileTabs((tabs) =>
      tabs.map((tab) =>
        tab.id === tabId && tab.title !== trimmed
          ? { ...tab, title: trimmed, description: trimmed }
          : tab
      )
    )
}

/** 关掉正显示这条对话的标签（例如删除对话后）。 */
export function closeThreadTab(threadName: string): void {
  const fileStore = useWorkspaceFileStore.getState()
  const open = fileStore.fileTabs.find(
    (tab) =>
      (tab.kind === "thread" || tab.kind === "expert-chat") &&
      tab.threadName === threadName
  )
  if (!open) return
  const nextTabs = fileStore.fileTabs.filter((tab) => tab !== open)
  fileStore.setFileTabs(nextTabs)
  if (fileStore.activeFileTabId === open.id) {
    fileStore.setActiveFileTabId(nextTabs[nextTabs.length - 1]?.id ?? null)
  }
}

/** 在中间工作区打开（或激活）全局专家编辑 Tab（无项目时也能直接配置专家）。 */
export function openExpertTab(expertId: string, title?: string | null): void {
  const id = buildExpertTabId(expertId)
  const displayTitle = title?.trim() || expertId
  const fileStore = useWorkspaceFileStore.getState()
  const existing = fileStore.fileTabs.find((tab) => tab.id === id)
  if (!existing) {
    const next: ExpertWorkspaceTab = {
      id,
      folderId: null,
      kind: "expert",
      expertId,
      lifetime: "global",
      title: displayTitle,
      description: displayTitle,
      path: null,
      readonly: true,
      loading: false,
      saveState: "idle",
      saveError: null,
    }
    fileStore.insertFileTab(next)
  } else if (existing.title !== displayTitle && displayTitle) {
    useWorkspaceFileStore
      .getState()
      .setFileTabs((tabs) =>
        tabs.map((tab) =>
          tab.id === id && tab.title !== displayTitle
            ? { ...tab, title: displayTitle, description: displayTitle }
            : tab
        )
      )
  }
  fileStore.setActiveFileTabId(id)
  useWorkspaceLayoutStore.getState().selectWorkspaceTab({
    kind: "file",
    id,
    type: "expert",
  })
}

/** 关闭单个全局专家编辑 Tab（例如删除专家后）。 */
export function closeExpertTab(expertId: string): void {
  const tabId = buildExpertTabId(expertId)
  const fileStore = useWorkspaceFileStore.getState()
  if (!fileStore.fileTabs.some((tab) => tab.id === tabId)) return
  const nextTabs = fileStore.fileTabs.filter((tab) => tab.id !== tabId)
  fileStore.setFileTabs(nextTabs)
  if (fileStore.activeFileTabId === tabId) {
    fileStore.setActiveFileTabId(nextTabs[nextTabs.length - 1]?.id ?? null)
  }
}
