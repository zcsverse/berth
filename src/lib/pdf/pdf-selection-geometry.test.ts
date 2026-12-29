import { describe, expect, it } from "vitest"
import { mergePdfSelectionRects } from "./pdf-selection-geometry"

describe("mergePdfSelectionRects", () => {
  it("joins same-line fragments across spaces and keeps line breaks separate", () => {
    const merged = mergePdfSelectionRects([
      { x: 0.1, y: 0.2, w: 0.2, h: 0.03 },
      { x: 0.31, y: 0.2, w: 0.29, h: 0.03 },
      { x: 0.1, y: 0.25, w: 0.2, h: 0.03 },
    ])
    expect(merged).toHaveLength(2)
    expect(merged[0]).toEqual({ x: 0.1, y: 0.2, w: 0.5, h: 0.03 })
    expect(merged[1]!.y).toBeCloseTo(0.25)
  })

  it("keeps two columns apart instead of bridging the gutter", () => {
    // 栏宽与栏间距取自双栏论文（letter，栏间约 1.25 倍行高）
    const merged = mergePdfSelectionRects(
      [
        { x: 0.51, y: 0.2, w: 0.41, h: 0.0124 },
        { x: 0.08, y: 0.2, w: 0.41, h: 0.0124 },
      ],
      792 / 612
    )
    expect(merged).toEqual([
      { x: 0.08, y: 0.2, w: 0.41, h: 0.0124 },
      { x: 0.51, y: 0.2, w: 0.41, h: 0.0124 },
    ])
  })

  it("trims overlapping neighbour lines so translucent fills do not stack", () => {
    const merged = mergePdfSelectionRects([
      { x: 0.1, y: 0.2, w: 0.4, h: 0.03 },
      { x: 0.1, y: 0.225, w: 0.4, h: 0.03 },
    ])
    expect(merged).toHaveLength(2)
    expect(merged[0]!.y + merged[0]!.h).toBeCloseTo(merged[1]!.y)
    expect(merged[1]!.y + merged[1]!.h).toBeCloseTo(0.255)
  })
})
