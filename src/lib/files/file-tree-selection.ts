import type { VisibleTreeRow } from "@/lib/files/file-tree-keyboard"

/** 文件树的选中状态。`focused` 是方向键所在的行，`anchor` 是 Shift 连选的起点。 */
export interface TreeSelectionState {
  focused?: string
  anchor?: string
  paths: ReadonlySet<string>
}

export function selectOne(path: string | undefined): TreeSelectionState {
  return {
    focused: path,
    anchor: path,
    paths: new Set(path === undefined ? [] : [path]),
  }
}

/** Ctrl / Cmd 点击：加选或取消这一行。 */
export function toggleSelected(
  state: TreeSelectionState,
  path: string
): TreeSelectionState {
  const paths = new Set(state.paths)
  if (!paths.delete(path)) {
    return { focused: path, anchor: path, paths: paths.add(path) }
  }
  const last = [...paths].pop()
  return { focused: last, anchor: last, paths }
}

/** Shift 点击 / Shift+方向键：选中起点到这一行之间看得见的全部行。 */
export function selectRange(
  state: TreeSelectionState,
  rows: readonly VisibleTreeRow[],
  path: string
): TreeSelectionState {
  const from = rows.findIndex((row) => row.path === state.anchor)
  const to = rows.findIndex((row) => row.path === path)
  if (from < 0 || to < 0) return selectOne(path)
  const range = rows.slice(Math.min(from, to), Math.max(from, to) + 1)
  return {
    focused: path,
    anchor: state.anchor,
    paths: new Set(range.map((row) => row.path)),
  }
}

/** 操作的对象：所在目录也被选中的不重复处理。 */
export function withoutNested<T extends { path: string }>(
  rows: readonly T[]
): T[] {
  return rows.filter(
    (row) => !rows.some((other) => row.path.startsWith(`${other.path}/`))
  )
}
