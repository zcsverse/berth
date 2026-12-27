import { removeTerminalRecord, terminateTerminalSession } from "@/lib/api"
import { extractAppCommandError } from "@/lib/app-error"
import { isTerminalTab } from "@/lib/workspace/primary-tabs"
import { useTabStore } from "@/stores/tab-store"

function terminalErrorCode(error: unknown): string | null {
  return extractAppCommandError(error)?.code ?? null
}

// 与宿主远程层的失败日志分级（remote/mod.rs `expected_non_error`）一致，改一处须同改另一处
export function isTerminalGoneError(error: unknown): boolean {
  const code = terminalErrorCode(error)
  return (
    code === "not_found" ||
    code === "terminal_not_found" ||
    code === "terminal_instance_expired" ||
    code === "terminal_exited"
  )
}

export function closeLocalTerminalTabs(terminalId: string): void {
  const { rawTabs, closeTab } = useTabStore.getState()
  const tabIds = rawTabs
    .filter((tab) => isTerminalTab(tab) && tab.terminalId === terminalId)
    .map((tab) => tab.id)

  for (const tabId of tabIds) closeTab(tabId)
}

export async function removeTerminalRecordIdempotent(
  terminalId: string
): Promise<void> {
  try {
    await removeTerminalRecord(terminalId)
  } catch (error) {
    if (!isTerminalGoneError(error)) throw error
  }
  closeLocalTerminalTabs(terminalId)
}

/** 结束终端进程；进程早已不在也算结束了。 */
export async function terminateTerminalProcess(
  terminalId: string
): Promise<void> {
  try {
    await terminateTerminalSession(terminalId)
  } catch (error) {
    if (!isTerminalGoneError(error)) throw error
  }
}

export async function terminateTerminalSessionIdempotent(
  terminalId: string
): Promise<void> {
  await terminateTerminalProcess(terminalId)
  await removeTerminalRecordIdempotent(terminalId)
}
