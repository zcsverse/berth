import { describe, expect, it } from "vitest"
import { paperPage, parseNote, serializeNote } from "./format"
import { bounds, lassoSelect, moveStroke } from "./ink"

describe("notebook format & ink", () => {
  it("round-trips markdown text and handwritten pages", () => {
    const page = paperPage("grid")
    page.strokes.push({
      tool: "pen",
      color: "#111827",
      width: 1.5,
      points: [10.123, 20.456, 0.512, 30.789, 40.999, 0.777],
    })
    const serialized = serializeNote({ text: "# Meeting", pages: [page] })
    const parsed = parseNote(serialized)
    expect(parsed.text).toBe("# Meeting")
    expect(parsed.pages).toHaveLength(1)
    expect(parsed.pages[0].bg).toEqual({ kind: "paper", style: "grid" })
    expect(parsed.pages[0].strokes[0].points).toEqual([
      10.1, 20.5, 0.51, 30.8, 41, 0.78,
    ])
  })

  it("selects, moves, and bounds strokes inside a lasso polygon", () => {
    const stroke = {
      tool: "pen" as const,
      color: "#111827",
      width: 2,
      points: [10, 10, 0.5, 20, 20, 0.5],
    }
    const selected = lassoSelect([stroke], [0, 0, 30, 0, 30, 30, 0, 30])
    expect(selected).toEqual([stroke])
    const moved = moveStroke(stroke, 5, -5)
    expect(moved.points).toEqual([15, 5, 0.5, 25, 15, 0.5])
    expect(bounds([moved])).toEqual({ x: 14, y: 4, w: 12, h: 12 })
  })
})
