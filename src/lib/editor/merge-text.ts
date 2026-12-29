import { diff } from "@codemirror/merge"
import { ChangeSet, Text } from "@codemirror/state"

/** 把 `from` 变成 `to` 要改的地方：只动不同的部分，光标和滚动位置不跟着跳。 */
export function textChanges(from: string, to: string) {
  return diff(from, to, { scanLimit: 500 }).map((change) => ({
    from: change.fromA,
    to: change.toA,
    insert: Text.of(to.slice(change.fromB, change.toB).split("\n")),
  }))
}

/** 两边都从 `base` 改起，合到一起。改到同一处时两边写的都留下，不丢字。 */
export function mergeText(base: string, mine: string, theirs: string): string {
  const changes = (to: string) =>
    ChangeSet.of(textChanges(base, to), base.length)
  const remote = changes(theirs)
  return changes(mine)
    .map(remote)
    .apply(Text.of(theirs.split("\n")))
    .toString()
}
