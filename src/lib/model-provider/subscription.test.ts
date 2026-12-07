import { describe, expect, it } from "vitest"
import {
  daysUntilYmd,
  formatCountdownSeconds,
  monthlyEquivalentByCurrency,
  nextManualResetTimestamp,
  type ProviderSubscriptionPayload,
} from "./subscription"

describe("provider subscription helpers", () => {
  it("computes monthly equivalent grouped by currency", () => {
    const subs: Record<string, ProviderSubscriptionPayload> = {
      "provider:1": {
        subscription: {
          billingMode: "subscription",
          price: 20,
          currency: "usd",
          cycle: { unit: "month", interval: 1 },
          autoRenew: true,
          remindDaysBefore: 3,
        },
        resetCards: [],
      },
      "provider:2": {
        subscription: {
          billingMode: "subscription",
          price: 120,
          currency: "USD",
          cycle: { unit: "year", interval: 1 },
          autoRenew: false,
          remindDaysBefore: 7,
        },
        resetCards: [],
      },
      "provider:3": {
        subscription: {
          billingMode: "quota_pack",
          price: 100,
          currency: "CNY",
          cycle: { unit: "month", interval: 1 },
          autoRenew: false,
          remindDaysBefore: 3,
        },
        resetCards: [],
      },
      "provider:4": {
        subscription: {
          billingMode: "pay_as_you_go",
          price: 50,
          currency: "USD",
          autoRenew: false,
          remindDaysBefore: 3,
        },
        resetCards: [],
      },
    }

    expect(monthlyEquivalentByCurrency(subs)).toEqual([
      { currency: "CNY", monthlyAmount: 100 },
      { currency: "USD", monthlyAmount: 30 },
    ])
  })

  it("computes days until YYYY-MM-DD relative to local date", () => {
    const now = new Date(2026, 11, 7, 14, 30, 0) // 2026-12-07
    expect(daysUntilYmd("2026-12-10", now)).toBe(3)
    expect(daysUntilYmd("2026-12-07", now)).toBe(0)
    expect(daysUntilYmd("2026-12-05", now)).toBe(-2)
    expect(daysUntilYmd("invalid", now)).toBeNull()
  })

  it("computes next manual reset for daily and monthly cycles", () => {
    const now = new Date(2026, 11, 7, 10, 0, 0)
    const dailyTs = nextManualResetTimestamp(
      { unit: "day", interval: 1, anchorTime: "00:00" },
      now
    )
    expect(dailyTs).toBe(
      Math.floor(new Date(2026, 11, 8, 0, 0, 0).getTime() / 1000)
    )

    const monthlyTs = nextManualResetTimestamp(
      { unit: "month", interval: 1, anchorDay: 1, anchorTime: "00:00" },
      now
    )
    expect(monthlyTs).toBe(
      Math.floor(new Date(2027, 0, 1, 0, 0, 0).getTime() / 1000)
    )
  })

  it("formats countdown seconds concisely", () => {
    expect(formatCountdownSeconds(2 * 86400 + 5 * 3600)).toBe("2d 5h")
    expect(formatCountdownSeconds(4 * 3600 + 20 * 60)).toBe("4h 20m")
    expect(formatCountdownSeconds(30 * 60)).toBe("30m")
  })
})
