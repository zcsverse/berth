import { describe, expect, it } from "vitest"
import {
  areaPath,
  monotonePath,
  niceBytesCeiling,
  placeSeries,
  smoothSeries,
  yForValue,
} from "./chart-geometry"

describe("chart-geometry", () => {
  it("returns empty runs when fewer than 2 points exist", () => {
    const end = 1_000_000
    const start = end - 60_000
    expect(
      placeSeries([], { start, end, width: 200, height: 60, max: 100 })
    ).toEqual([])
    expect(
      placeSeries([{ at: end - 3000, value: 40 }], {
        start,
        end,
        width: 200,
        height: 60,
        max: 100,
      })
    ).toEqual([])
  })

  it("splits runs across sampling gaps without bridging them", () => {
    const end = 200_000
    const start = 0
    const points = [
      { at: 10_000, value: 20 },
      { at: 13_000, value: 30 },
      { at: 16_000, value: 40 },
      // 超过 35s 断档
      { at: 90_000, value: 80 },
      { at: 93_000, value: 85 },
    ]
    const runs = placeSeries(points, {
      start,
      end,
      width: 200,
      height: 60,
      pad: 4,
      max: 100,
      gapMs: 35_000,
    })

    expect(runs).toHaveLength(2)
    expect(runs[0]).toHaveLength(3)
    expect(runs[1]).toHaveLength(2)
  })

  it("generates monotone cubic control points strictly within [pad, height - pad]", () => {
    const height = 80
    const pad = 4
    const end = 30_000
    const points = [
      { at: 0, value: 0 },
      { at: 3_000, value: 100 },
      { at: 6_000, value: 100 },
      { at: 9_000, value: 0 },
      { at: 12_000, value: 98 },
      { at: 15_000, value: 2 },
    ]
    const runs = placeSeries(points, {
      start: 0,
      end,
      width: 300,
      height,
      pad,
      max: 100,
    })
    expect(runs).toHaveLength(1)
    const d = monotonePath(runs[0])
    expect(d.startsWith("M")).toBe(true)

    // 提取所有坐标对并验证 y 值严格未过冲
    const coords = [...d.matchAll(/(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)]
    expect(coords.length).toBeGreaterThan(5)
    for (const [, , yStr] of coords) {
      const y = Number(yStr)
      expect(y).toBeGreaterThanOrEqual(pad - 0.1)
      expect(y).toBeLessThanOrEqual(height - pad + 0.1)
    }

    const area = areaPath(runs[0], height - pad)
    expect(area.endsWith("Z")).toBe(true)
  })

  it("averages every 20 seconds and drops points before the window", () => {
    expect(
      smoothSeries(
        [
          { at: 5_000, value: 99 },
          { at: 20_000, value: 10 },
          { at: 30_000, value: 30 },
          { at: 41_000, value: 50 },
        ],
        10_000
      )
    ).toEqual([
      { at: 30_000, value: 20 },
      { at: 41_000, value: 50 },
    ])
  })

  it("picks a round byte ceiling at or above the peak", () => {
    expect(niceBytesCeiling(0)).toBe(1024)
    expect(niceBytesCeiling(300 * 1024)).toBe(500 * 1024)
    expect(niceBytesCeiling(501 * 1024)).toBe(1024 ** 2)
    expect(niceBytesCeiling(3 * 1024 ** 2)).toBe(5 * 1024 ** 2)
  })

  it("maps y values accurately", () => {
    expect(yForValue(100, 100, 80, 4)).toBe(4)
    expect(yForValue(0, 100, 80, 4)).toBe(76)
  })
})
