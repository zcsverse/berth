import { describe, expect, it } from "vitest"
import { CPU_THRESHOLDS, levelOf, toRelativeAge } from "./device-health"

describe("device-health", () => {
  it("classifies metric levels at exact threshold boundaries", () => {
    expect(levelOf(69.9, CPU_THRESHOLDS)).toBe("ok")
    expect(levelOf(70, CPU_THRESHOLDS)).toBe("busy")
    expect(levelOf(85, CPU_THRESHOLDS)).toBe("strained")
    expect(levelOf(95, CPU_THRESHOLDS)).toBe("critical")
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
