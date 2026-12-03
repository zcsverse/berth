import { describe, expect, it } from "vitest"
import { bounds, lassoSelect, moveStroke } from "../ink.js"

const stroke = (...xy) => ({
  tool: "pen",
  color: "#000000",
  width: 2,
  points: xy.flatMap(([x, y]) => [x, y, 0.5]),
})
const square = [0, 0, 100, 0, 100, 100, 0, 100]

describe("lasso", () => {
  it("selects strokes mostly inside the loop", () => {
    const inside = stroke([10, 10], [20, 20])
    const half = stroke([90, 50], [150, 50])
    const outside = stroke([150, 150], [160, 160], [170, 170])
    expect(lassoSelect([inside, half, outside], square)).toEqual([inside, half])
    expect(lassoSelect([inside], [0, 0, 10, 10])).toEqual([])
  })

  it("moves a copy and measures it", () => {
    const s = stroke([10, 10], [20, 30])
    const moved = moveStroke(s, 5, -5)
    expect(moved.points).toEqual([15, 5, 0.5, 25, 25, 0.5])
    expect(s.points[0]).toBe(10)
    expect(bounds([moved])).toEqual({ x: 14, y: 4, w: 12, h: 22 })
  })
})
