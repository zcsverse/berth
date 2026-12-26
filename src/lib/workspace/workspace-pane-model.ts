import {
  workspaceTabKey,
  type WorkspacePane,
  type WorkspaceTabRef,
} from "@/lib/workspace/workspace-tab-placement"

export const WORKSPACE_PANES: readonly WorkspacePane[] = [
  "files",
  "files-split",
  "conversation",
]

export function workspaceTabRefEqual(
  left: WorkspaceTabRef | null,
  right: WorkspaceTabRef | null
): boolean {
  return left?.kind === right?.kind && left?.id === right?.id
}

/** 记住的 tab 不在了就换同组第一个；全局 tab（设置）只在被点名时激活，不拿来补位。 */
export function reconcilePaneActiveTab(
  remembered: WorkspaceTabRef | null,
  tabs: readonly WorkspaceTabRef[]
): WorkspaceTabRef | null {
  if (
    remembered &&
    tabs.some((tab) => workspaceTabKey(tab) === workspaceTabKey(remembered))
  ) {
    return remembered
  }
  return tabs.find((tab) => tab.kind !== "global") ?? null
}
