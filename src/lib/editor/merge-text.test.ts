import { expect, it } from "vitest"
import { mergeText } from "./merge-text"

const base = "- [ ] Token\n- [ ] 向量\n\n### Token\n正文\n\n### 向量\n正文\n"

it("打勾和记错题同时发生，两边都在", () => {
  const mine = base.replace("- [ ] 向量", "- [x] 向量")
  const theirs = base.replace(
    "### Token\n正文\n",
    "### Token\n正文\n\n#### 错题\n以为是一个词\n"
  )
  expect(mergeText(base, mine, theirs)).toBe(
    theirs.replace("- [ ] 向量", "- [x] 向量")
  )
  expect(mergeText(base, base, theirs)).toBe(theirs)
  expect(mergeText(base, mine, base)).toBe(mine)
})

it("在同一处各写一段，两段都留下", () => {
  const merged = mergeText(base, base + "我写的\n", base + "别处写的\n")
  expect(merged).toContain("我写的")
  expect(merged).toContain("别处写的")
})
