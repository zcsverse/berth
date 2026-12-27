import { expect, it } from "vitest"
import {
  selectOne,
  selectRange,
  toggleSelected,
  withoutNested,
} from "./file-tree-selection"

const rows = ["a", "a/1", "a/2", "b", "c"].map((path) => ({
  path,
  kind: "file" as const,
  parentPath: null,
  isExpanded: false,
}))
const paths = (state: { paths: ReadonlySet<string> }) => [...state.paths]

it("加选、取消；取消到最后一个时方向键停在它上面", () => {
  const two = toggleSelected(selectOne("a"), "c")
  expect(paths(two)).toEqual(["a", "c"])
  const one = toggleSelected(two, "c")
  expect(one).toEqual(selectOne("a"))
  expect(toggleSelected(one, "a")).toEqual(selectOne(undefined))
})

it("连选从起点算，往回选会缩小；起点不在了就只选这一行", () => {
  const down = selectRange(selectOne("a/1"), rows, "c")
  expect(paths(down)).toEqual(["a/1", "a/2", "b", "c"])
  expect(paths(selectRange(down, rows, "a"))).toEqual(["a", "a/1"])
  expect(selectRange(selectOne("gone"), rows, "b")).toEqual(selectOne("b"))
})

it("目录选中时里面的不再单独处理，名字只是开头相同的不算", () => {
  const picked = ["a", "a/1", "ab"].map((path) => ({ path }))
  expect(withoutNested(picked).map(({ path }) => path)).toEqual(["a", "ab"])
})
