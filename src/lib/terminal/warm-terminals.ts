/** 每个 tab 组最多挂着的终端 xterm 数（含当前可见的；可见的多于此数时全部保留）；每个约 15 MB。 */
export const MAX_WARM_TERMINALS = 4

const REMOTE_PREFIX = "berth-device://"

export function isRemoteResourceId(id: string): boolean {
  return id.startsWith(REMOTE_PREFIX)
}

/**
 * 显示过的终端按最近显示排序（最近的在末尾），截到上限；当前可见的永不截掉。
 * 超出上限淘汰不可见终端时，优先淘汰本机终端、尽量保留远程（`berth-device://`）终端，
 * 避免本机新开终端把远程终端挤掉后切回重拉快照。
 * 已退出、不可见的直接卸掉，再显示时由 termd 快照恢复。
 */
export function nextWarmTerminalIds(
  prev: readonly string[],
  liveIds: ReadonlySet<string>,
  shownIds: readonly string[],
  exitedIds: ReadonlySet<string>
): readonly string[] {
  const shown = new Set(shownIds)
  const hidden = prev.filter(
    (id) => liveIds.has(id) && !shown.has(id) && !exitedIds.has(id)
  )
  const cap = Math.max(MAX_WARM_TERMINALS, shown.size)
  const hiddenBudget = Math.max(0, cap - shown.size)

  let keptHidden = hidden
  if (hidden.length > hiddenBudget) {
    let toDrop = hidden.length - hiddenBudget
    const dropped = new Set<string>()
    // 第一轮：按从旧到新优先淘汰本机不可见终端。
    for (const id of hidden) {
      if (toDrop === 0) break
      if (!isRemoteResourceId(id)) {
        dropped.add(id)
        toDrop -= 1
      }
    }
    // 第二轮：若仍超限（剩余均为远程终端），按从旧到新淘汰远程终端。
    for (const id of hidden) {
      if (toDrop === 0) break
      if (!dropped.has(id)) {
        dropped.add(id)
        toDrop -= 1
      }
    }
    keptHidden = hidden.filter((id) => !dropped.has(id))
  }

  const next = [...keptHidden, ...shown]
  return next.length === prev.length && next.every((id, i) => id === prev[i])
    ? prev
    : next
}
