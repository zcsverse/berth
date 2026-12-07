import { describe, expect, it } from "vitest"
import {
  daysUntilExpiry,
  detectOsKind,
  expiryLevel,
  formatBytes,
  formatPriceTag,
  lossBlockClass,
  quotaInputToBytes,
  regionFlag,
  rttBlockClass,
  splitBytesToQuotaInput,
} from "./probe-format"

describe("probe-format", () => {
  it("converts valid ISO country codes to flag emojis", () => {
    expect(regionFlag("us")).toBe("🇺🇸")
    expect(regionFlag("HK")).toBe("🇭🇰")
    expect(regionFlag("jp")).toBe("🇯🇵")
    expect(regionFlag("CN")).toBe("🇨🇳")
    expect(regionFlag("")).toBeNull()
    expect(regionFlag("USA")).toBeNull()
    expect(regionFlag("12")).toBeNull()
  })

  it("detects OS icon kind from stats.os strings", () => {
    expect(detectOsKind("Ubuntu 24.04.1 LTS")).toBe("ubuntu")
    expect(detectOsKind("Debian GNU/Linux 12")).toBe("debian")
    expect(detectOsKind("Rocky Linux 9.4")).toBe("centos")
    expect(detectOsKind("Alpine Linux v3.20")).toBe("alpine")
    expect(detectOsKind("Arch Linux")).toBe("arch")
    expect(detectOsKind("macOS 15.1")).toBe("macos")
    expect(detectOsKind("Windows 11 Pro")).toBe("windows")
    expect(detectOsKind("Linux 6.8")).toBe("linux")
  })

  it("computes days until expiry and severity level", () => {
    const now = new Date(2026, 5, 10) // 2026-06-10
    expect(daysUntilExpiry("2026-06-10", now)).toBe(0)
    expect(daysUntilExpiry("2026-06-08", now)).toBe(-2)
    expect(daysUntilExpiry("2026-06-15", now)).toBe(5)
    expect(daysUntilExpiry("2026-07-01", now)).toBe(21)
    expect(daysUntilExpiry("2026-10-01", now)).toBeGreaterThan(30)
    expect(daysUntilExpiry("2026-02-31", now)).toBeNull()
    expect(daysUntilExpiry("invalid", now)).toBeNull()

    expect(expiryLevel(-1)).toBe("expired")
    expect(expiryLevel(0)).toBe("expired")
    expect(expiryLevel(5)).toBe("warning")
    expect(expiryLevel(20)).toBe("notice")
    expect(expiryLevel(60)).toBe("ok")
  })

  it("formats price tags for CNY and international currencies", () => {
    const labels = {
      month: "月",
      quarter: "季",
      year: "年",
      onetime: "一次性",
    }
    expect(formatPriceTag(5.49, "USD", "month", labels)).toBe("USD 5.49/月")
    expect(formatPriceTag(39, "CNY", "month", labels)).toBe("¥39/月")
    expect(formatPriceTag(99.5, "EUR", "year", labels)).toBe("EUR 99.5/年")
    expect(formatPriceTag(199, "CNY", "onetime", labels)).toBe("¥199 · 一次性")
    expect(formatPriceTag(undefined, "USD", "month", labels)).toBeNull()
  })

  it("classifies RTT and loss block colors by threshold", () => {
    expect(rttBlockClass(null)).toContain("destructive")
    expect(rttBlockClass(32)).toContain("emerald")
    expect(rttBlockClass(120)).toContain("amber")
    expect(rttBlockClass(240)).toContain("orange")
    expect(lossBlockClass(null)).toContain("destructive")
    expect(lossBlockClass(18)).toContain("emerald")
  })

  it("converts quota GB/TB inputs and formats bytes", () => {
    const oneTb = 1024 ** 4
    expect(quotaInputToBytes("1", "TB")).toBe(oneTb)
    expect(splitBytesToQuotaInput(oneTb)).toEqual({ value: "1", unit: "TB" })
    expect(splitBytesToQuotaInput(500 * 1024 ** 3)).toEqual({
      value: "500",
      unit: "GB",
    })
    expect(formatBytes(1024 ** 3)).toBe("1.0 GB")
  })
})
