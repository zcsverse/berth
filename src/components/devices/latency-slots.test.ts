import { describe, expect, it } from "vitest"
import {
  latencySlots,
  mergeHistory,
  SLOT_COUNT,
  SLOT_MS,
} from "./latency-slots"

describe("latencySlots", () => {
  const end = 1_800_000_000_000
  /** 倒数第 `slot` 格里的一批探测。 */
  const batch = (slot: number, values: Array<number | null>) =>
    values.map((rttMs, index) => ({
      at: end - slot * SLOT_MS + index * 60_000,
      rttMs,
    }))

  it("按半小时归格：没探测、正常、偏慢、偶尔丢包、丢包严重各有状态", () => {
    const slots = latencySlots(
      [
        ...batch(5, [40, 42, 1100]), // 一次尖峰不算慢
        ...batch(4, [120, 130, 140]),
        ...batch(3, [...Array(19).fill(40), null]),
        ...batch(2, [40, null]),
        { at: end, rttMs: 30 },
      ],
      end
    )
    expect(slots).toHaveLength(SLOT_COUNT)
    expect(slots.slice(-6).map((slot) => slot.state)).toEqual([
      "empty",
      "ok",
      "slow",
      "slow",
      "bad",
      "ok",
    ])
    expect(slots[SLOT_COUNT - 5].rttMs).toBe(42)
    expect(slots[SLOT_COUNT - 2].lossPercent).toBe(50)
  })

  it("窗口之外的记录不算进来", () => {
    const slots = latencySlots(
      [
        { at: end - 25 * 3_600_000, rttMs: 1 },
        { at: end + 1, rttMs: 1 },
      ],
      end
    )
    expect(slots.every((slot) => slot.state === "empty")).toBe(true)
  })
})

it("新的一小时接在已有记录后面：不重复、去掉超过一天的、丢包率按整段算", () => {
  const hour = 3_600_000
  const now = 1_800_000_000_000
  const history = (
    at: number,
    hours: number,
    samples: Array<[number, number | null]>
  ) => ({
    at,
    hours,
    monitors: [
      {
        id: "a",
        name: "A",
        host: "a.com",
        port: 443,
        lossPercent: 0,
        sampleCount: samples.length,
        samples: samples.map(([time, rttMs]) => ({ at: time, rttMs })),
      },
    ],
  })
  const merged = mergeHistory(
    history(now - 60_000, 24, [
      [now - 24 * hour - 1, 9],
      [now - 2 * hour, null],
      [now - hour / 2, 40],
    ]),
    history(now, 1, [
      [now - hour / 2, 40],
      [now - 1, 41],
      [now, 42],
    ])
  )
  expect(merged.monitors[0].samples.map((item) => item.rttMs)).toEqual([
    null,
    40,
    41,
    42,
  ])
  expect(merged.monitors[0].lossPercent).toBe(25)
})
