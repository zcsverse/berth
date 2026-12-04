import { describe, expect, it } from "vitest"

import { computeLineDiff, computeMergeHunks } from "./merge-diff"

describe("computeLineDiff", () => {
  it("anchors insertions, deletions and replacements at base lines", () => {
    expect(computeLineDiff(["a", "b", "c"], ["a", "x", "b", "c"])).toEqual([
      { baseStart: 1, baseCount: 0, newLines: ["x"] },
    ])
    expect(computeLineDiff(["a", "b", "c"], ["a", "c"])).toEqual([
      { baseStart: 1, baseCount: 1, newLines: [] },
    ])
    expect(computeLineDiff(["a", "b", "c"], ["a", "B", "c"])).toEqual([
      { baseStart: 1, baseCount: 1, newLines: ["B"] },
    ])
    expect(computeLineDiff([], [])).toEqual([])
  })

  it("diffs large files without a quadratic table", () => {
    const a = Array.from({ length: 50_000 }, (_, i) => `line ${i}`)
    const b = [...a]
    b[25_000] = "changed"
    const started = performance.now()
    expect(computeLineDiff(a, b)).toEqual([
      { baseStart: 25_000, baseCount: 1, newLines: ["changed"] },
    ])
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

describe("computeMergeHunks", () => {
  it("separates one-sided changes from conflicts", () => {
    const hunks = computeMergeHunks("a\nb\nc\nd", "A\nb\nc\nd", "a\nb\nc\nD")
    expect(hunks.map((h) => h.type)).toEqual(["left-only", "right-only"])
    const conflict = computeMergeHunks("a\nb", "x\nb", "y\nb")
    expect(conflict.map((h) => h.type)).toEqual(["conflict"])
  })
})
