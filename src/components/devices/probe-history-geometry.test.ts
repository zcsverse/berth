import { describe, expect, it } from "vitest"
import {
  buildProbeHistoryGeometry,
  findNearestHistoryPoint,
  formatHourMinute,
  niceLatencyCeiling,
} from "./probe-history-geometry"

describe("probe-history-geometry", () => {
  it("computes nice Y-axis ceilings for latency values", () => {
    expect(niceLatencyCeiling(0)).toBe(100)
    expect(niceLatencyCeiling(12)).toBe(20)
    expect(niceLatencyCeiling(35)).toBe(50)
    expect(niceLatencyCeiling(80)).toBe(100)
    expect(niceLatencyCeiling(150)).toBe(200)
    expect(niceLatencyCeiling(280)).toBe(350)
  })

  it("splits polyline segments on packet loss and large time gaps", () => {
    const now = 1_700_000_000_000
    const min = 60_000
    const samples = [
      { at: now - 60 * min, rttMs: 25 },
      { at: now - 59 * min, rttMs: 30 },
      { at: now - 58 * min, rttMs: null }, // 丢包断开
      { at: now - 57 * min, rttMs: 40 },
      { at: now - 20 * min, rttMs: 35 }, // 超过 15 分钟断档，再次断开
      { at: now - 19 * min, rttMs: 32 },
    ]
    const geo = buildProbeHistoryGeometry(samples, {
      width: 600,
      height: 160,
      hours: 24,
      nowMs: now,
    })

    expect(geo.segments.length).toBe(3)
    expect(geo.segments[0]).toHaveLength(2)
    expect(geo.segments[1]).toHaveLength(1)
    expect(geo.segments[2]).toHaveLength(2)
    expect(geo.lossPoints).toHaveLength(1)
    expect(geo.allPoints).toHaveLength(6)
    expect(geo.yMax).toBe(50)
  })

  it("finds nearest point within snap threshold and formats HH:mm", () => {
    const now = new Date(2026, 5, 10, 9, 5, 0).getTime()
    expect(formatHourMinute(now)).toBe("09:05")

    const pts = [
      { x: 100, y: 50, sample: { at: now - 60_000, rttMs: 20 } },
      { x: 200, y: 60, sample: { at: now, rttMs: 30 } },
    ]
    expect(findNearestHistoryPoint(pts, 108)?.sample.rttMs).toBe(20)
    expect(findNearestHistoryPoint(pts, 195)?.sample.rttMs).toBe(30)
    expect(findNearestHistoryPoint(pts, 150, 10)).toBeNull()
  })
})
