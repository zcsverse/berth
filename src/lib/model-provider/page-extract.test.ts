import { describe, expect, it } from "vitest"
import { extractBillingInfoFromPageText } from "./page-extract"

describe("extractBillingInfoFromPageText", () => {
  it("extracts Chinese relay console fields (expiry, reset cards, balance, price)", () => {
    const sample = `
      个人中心 - 套餐管理
      当前套餐：Pro 包月套餐 ¥99/月
      到期时间：2026-12-31 23:59:59
      可用余额：¥42.50
      已用额度：35%
      当前重置卡：3 张（月底清零）
    `
    const extracted = extractBillingInfoFromPageText(sample)
    expect(extracted.expiresAt).toBe("2026-12-31")
    expect(extracted.resetCardCount).toBe(3)
    expect(extracted.remainingBalance).toBe(42.5)
    expect(extracted.balanceCurrency).toBe("CNY")
    expect(extracted.remainingPercent).toBe(65)
    expect(extracted.price).toBe(99)
    expect(extracted.currency).toBe("CNY")
    expect(extracted.cycle).toEqual({ unit: "month", interval: 1 })
  })

  it("extracts English official billing page fields", () => {
    const sample = `
      Billing & Plan
      Claude Pro - $20/month
      Renews on Jan 15, 2027
      Remaining quota: 78%
      Reset cards: 2
    `
    const extracted = extractBillingInfoFromPageText(sample)
    expect(extracted.expiresAt).toBe("2027-01-15")
    expect(extracted.price).toBe(20)
    expect(extracted.currency).toBe("USD")
    expect(extracted.remainingPercent).toBe(78)
    expect(extracted.resetCardCount).toBe(2)
  })

  it("returns empty matchedFields when page has no recognizable billing text", () => {
    const extracted = extractBillingInfoFromPageText("Welcome to sign in")
    expect(extracted.matchedFields).toEqual([])
  })
})
