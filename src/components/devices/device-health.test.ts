import { describe, expect, it } from "vitest"
import type { DeviceStats } from "@/lib/transport/device"
import {
  CPU_THRESHOLDS,
  evaluateDeviceHealth,
  levelOf,
  levelPipsCount,
  metricValueToneClass,
  toRelativeAge,
} from "./device-health"

function makeStats(overrides?: Partial<DeviceStats>): DeviceStats {
  return {
    at: 1000,
    host: "dev-box",
    os: "linux",
    arch: "x86_64",
    uptime: 3600,
    cpu: { percent: 25, cores: 8 },
    load: [0.5, 0.4, 0.3],
    memory: { used: 4_000_000_000, total: 16_000_000_000 },
    swap: { used: 0, total: 0 },
    disks: [{ mount: "/", used: 40_000_000_000, total: 100_000_000_000 }],
    net: { rx: 0, tx: 0 },
    ...overrides,
  }
}

describe("device-health", () => {
  it("classifies metric levels at exact threshold boundaries", () => {
    expect(levelOf(69.9, CPU_THRESHOLDS)).toBe("ok")
    expect(levelOf(70, CPU_THRESHOLDS)).toBe("busy")
    expect(levelOf(85, CPU_THRESHOLDS)).toBe("strained")
    expect(levelOf(95, CPU_THRESHOLDS)).toBe("critical")
  })

  it("picks the worst active level and sorts reasons by severity", () => {
    const summary = evaluateDeviceHealth(
      makeStats({
        cpu: { percent: 86, cores: 8 },
        memory: { used: 15_360_000_000, total: 16_000_000_000 }, // 96% critical
        disks: [{ mount: "/", used: 82_000_000_000, total: 100_000_000_000 }], // 82% busy
      }),
      false
    )

    expect(summary.level).toBe("critical")
    expect(summary.cpuLevel).toBe("strained")
    expect(summary.memLevel).toBe("critical")
    expect(summary.diskLevel).toBe("busy")
    expect(summary.reasons.map((r) => `${r.metric}:${r.level}`)).toEqual([
      "memory:critical",
      "cpu:strained",
      "disk:busy",
    ])
  })

  it("keeps last metric percentages when offline without active reasons", () => {
    const summary = evaluateDeviceHealth(
      makeStats({ cpu: { percent: 92, cores: 8 } }),
      true
    )

    expect(summary.level).toBe("offline")
    expect(summary.reasons).toEqual([])
    expect(levelPipsCount("offline")).toBe(0)
  })

  it("keeps OK numeric value in foreground text color and maps pips 1..4", () => {
    expect(metricValueToneClass("ok")).toBe("text-foreground")
    expect(metricValueToneClass("busy")).not.toBe("text-foreground")
    expect(levelPipsCount("ok")).toBe(1)
    expect(levelPipsCount("busy")).toBe(2)
    expect(levelPipsCount("strained")).toBe(3)
    expect(levelPipsCount("critical")).toBe(4)
  })

  it("formats relative ages across buckets", () => {
    expect(toRelativeAge(2000)).toEqual({ unit: "justNow" })
    expect(toRelativeAge(12_000)).toEqual({ unit: "seconds", value: 12 })
    expect(toRelativeAge(5 * 60_000)).toEqual({ unit: "minutes", value: 5 })
    expect(toRelativeAge(2 * 3600_000 + 14 * 60_000)).toEqual({
      unit: "hours",
      value: 2,
      minutes: 14,
    })
    expect(toRelativeAge(26 * 3600_000)).toEqual({
      unit: "days",
      value: 1,
      hours: 2,
    })
  })
})
