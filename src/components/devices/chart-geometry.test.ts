import { describe, expect, it } from "vitest"
import { CPU_THRESHOLDS } from "./device-health"
import {
  areaPath,
  computeSeriesStats,
  monotonePath,
  placeSeries,
  thresholdGradientStops,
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

  it("computes avg, peak and latest inside window", () => {
    const stats = computeSeriesStats(
      [
        { at: 100, value: 99 },
        { at: 1000, value: 20 },
        { at: 2000, value: 80 },
        { at: 3000, value: 50 },
      ],
      500
    )
    expect(stats.count).toBe(3)
    expect(stats.avg).toBeCloseTo(50, 5)
    expect(stats.peak).toBe(80)
    expect(stats.peakPoint?.at).toBe(2000)
    expect(stats.latest?.at).toBe(3000)
  })

  it("maps y values and threshold gradient stops accurately", () => {
    expect(yForValue(100, 100, 80, 4)).toBe(4)
    expect(yForValue(0, 100, 80, 4)).toBe(76)
    const stops = thresholdGradientStops(CPU_THRESHOLDS, 100)
    expect(stops[0].offset).toBe("0%")
    expect(stops[stops.length - 1].offset).toBe("100%")
    expect(stops.some((s) => s.offset === "85.0%")).toBe(true)
  })
})
