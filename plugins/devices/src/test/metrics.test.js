import { describe, expect, it } from "vitest"
import { polyline, pushRing, rates, tone } from "../../ui/metrics.js"

describe("rates", () => {
  it("divides the byte delta by the elapsed seconds", () => {
    expect(
      rates({ at: 1000, rx: 100, tx: 50 }, { at: 2000, rx: 300, tx: 50 })
    ).toEqual({
      rx: 200,
      tx: 0,
    })
  })

  it("drops a non-positive interval or a counter wrap", () => {
    expect(rates(null, { at: 1, rx: 1, tx: 1 })).toBeNull()
    expect(rates({ at: 5, rx: 1, tx: 1 }, { at: 5, rx: 2, tx: 2 })).toBeNull()
    expect(rates({ at: 5, rx: 1, tx: 1 }, { at: 4, rx: 9, tx: 9 })).toBeNull()
    expect(
      rates({ at: 1, rx: 200, tx: 10 }, { at: 2, rx: 50, tx: 10 })
    ).toBeNull()
  })
})

describe("pushRing", () => {
  it("keeps only the newest cap items", () => {
    const buf = []
    for (const n of [1, 2, 3, 4, 5]) pushRing(buf, n, 3)
    expect(buf).toEqual([3, 4, 5])
  })
})

describe("polyline", () => {
  it("emits one point per value", () => {
    const points = polyline([0, 50, 100], 20, 10, 100).split(" ")
    expect(points).toHaveLength(3)
    expect(points[0]).toBe("0.0,10.0")
    expect(points[2]).toBe("20.0,0.0")
  })
})

describe("tone", () => {
  it("warns at 80 and is dangerous at 90", () => {
    expect(tone(79.9)).toBe("ok")
    expect(tone(80)).toBe("warn")
    expect(tone(90)).toBe("danger")
    expect(tone(null)).toBe("ok")
  })
})
