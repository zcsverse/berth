/**
 * 从已渲染的控制台网页纯文本中本地提取订阅到期日、重置卡余量、余额/剩余百分比与价格。
 * 纯本地正则解析，零网络请求，结果交由用户确认后再回填表单。
 */

import type { BillingCycle, CycleUnit } from "./subscription"

export interface ExtractedBillingInfo {
  expiresAt?: string
  price?: number
  currency?: string
  cycle?: BillingCycle
  resetCardCount?: number
  remainingBalance?: number
  balanceCurrency?: string
  remainingPercent?: number
  /** 本次提取命中的原始片段，便于核对 */
  matchedFields: string[]
}

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
}

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function formatYmd(year: number, month: number, day: number): string | null {
  if (
    year < 2020 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null
  }
  return `${year}-${pad2(month)}-${pad2(day)}`
}

function extractDateFromSlice(slice: string): string | null {
  // 2026-12-31 / 2026/12/31 / 2026.12.31 / 2026年12月31日
  const iso = slice.match(
    /(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/
  )
  if (iso) {
    return formatYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]))
  }
  // Dec 31, 2026 / January 15, 2027
  const eng = slice.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/i
  )
  if (eng) {
    const m = MONTH_MAP[eng[1].toLowerCase()]
    if (m) return formatYmd(Number(eng[3]), m, Number(eng[2]))
  }
  return null
}

function normalizeCurrency(symbolOrCode: string): string {
  const raw = symbolOrCode.trim().toUpperCase()
  if (raw === "$" || raw === "US$" || raw === "USD") return "USD"
  if (
    raw === "¥" ||
    raw === "￥" ||
    raw === "RMB" ||
    raw === "CNY" ||
    raw === "元"
  ) {
    return "CNY"
  }
  if (raw === "€" || raw === "EUR") return "EUR"
  return raw || "USD"
}

export function extractBillingInfoFromPageText(
  rawText: string,
  now: Date = new Date()
): ExtractedBillingInfo {
  const text = rawText.replace(/\r\n/g, "\n")
  const result: ExtractedBillingInfo = { matchedFields: [] }

  // 1. 到期日 / 续费日
  const expiryPatterns = [
    /(?:到期(?:时间|日期)?|有效期(?:至)?|过期(?:时间|日期)?|续费(?:时间|日期)?|下次(?:扣费|续费)|renews?\s+on|expires?\s+(?:on|at)?|valid\s+until|next\s+billing(?:\s+date)?|billing\s+date)[^\n]{0,40}/gi,
  ]
  for (const pattern of expiryPatterns) {
    const matches = text.match(pattern)
    if (!matches) continue
    for (const seg of matches) {
      const ymd = extractDateFromSlice(seg)
      if (ymd) {
        result.expiresAt = ymd
        result.matchedFields.push(`expiresAt:${ymd}`)
        break
      }
      // 相对天数：如「剩余 12 天」
      const relDays = seg.match(/(?:剩余|还有)\s*(\d{1,3})\s*天/)
      if (relDays) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate())
        d.setDate(d.getDate() + Number(relDays[1]))
        const ymdRel = formatYmd(d.getFullYear(), d.getMonth() + 1, d.getDate())
        if (ymdRel) {
          result.expiresAt = ymdRel
          result.matchedFields.push(`expiresAt:${ymdRel}`)
          break
        }
      }
    }
    if (result.expiresAt) break
  }

  // 2. 重置卡数量
  const cardPatterns = [
    /(?:重置卡|重置次数|手动重置|reset\s*cards?|reset\s*tokens?)[^\n]{0,24}?(\d{1,3})\s*(?:张|次|个)?/i,
    /(\d{1,3})\s*(?:张|个)?\s*(?:可用)?(?:重置卡|reset\s*cards?)/i,
  ]
  for (const pattern of cardPatterns) {
    const m = text.match(pattern)
    if (m) {
      const count = Number(m[1])
      if (Number.isFinite(count) && count >= 0) {
        result.resetCardCount = count
        result.matchedFields.push(`resetCardCount:${count}`)
        break
      }
    }
  }

  // 3. 剩余百分比 / 已用百分比
  const remPctMatch = text.match(
    /(?:剩余(?:额度|配额)?|remaining(?:\s+quota)?)[^\n]{0,20}?(\d{1,3})\s*%/i
  )
  if (remPctMatch) {
    const pct = Math.min(100, Math.max(0, Number(remPctMatch[1])))
    result.remainingPercent = pct
    result.matchedFields.push(`remainingPercent:${pct}`)
  } else {
    const usedPctMatch = text.match(
      /(?:已用(?:额度|配额)?|used(?:\s+quota)?)[^\n]{0,20}?(\d{1,3})\s*%/i
    )
    if (usedPctMatch) {
      const pct = Math.min(100, Math.max(0, 100 - Number(usedPctMatch[1])))
      result.remainingPercent = pct
      result.matchedFields.push(`remainingPercent:${pct}`)
    }
  }

  // 4. 余额金额
  const balanceMatch = text.match(
    /(?:当前余额|账户余额|剩余余额|可用余额|剩余额度|balance|credits?\s+remaining|remaining\s+balance)[^\n]{0,24}?(US\$|\$|¥|￥|€|USD|CNY|RMB)?\s*(\d+(?:,\d{3})*(?:\.\d{1,4})?)\s*(USD|CNY|RMB|EUR|元)?/i
  )
  if (balanceMatch) {
    const num = Number(balanceMatch[2].replace(/,/g, ""))
    if (Number.isFinite(num)) {
      result.remainingBalance = Math.round(num * 100) / 100
      const cur = balanceMatch[1] || balanceMatch[3]
      if (cur) result.balanceCurrency = normalizeCurrency(cur)
      result.matchedFields.push(`remainingBalance:${result.remainingBalance}`)
    }
  }

  // 5. 订阅价格与周期（如 $20/month、¥99/月）
  const priceMatch = text.match(
    /(US\$|\$|¥|￥|€)\s*(\d+(?:\.\d{1,2})?)\s*\/\s*(month|mo|year|yr|week|wk|day|月|年|周|天)/i
  )
  if (priceMatch) {
    const amount = Number(priceMatch[2])
    if (Number.isFinite(amount) && amount > 0) {
      result.price = amount
      result.currency = normalizeCurrency(priceMatch[1])
      const rawUnit = priceMatch[3].toLowerCase()
      let unit: CycleUnit = "month"
      if (rawUnit === "year" || rawUnit === "yr" || rawUnit === "年") {
        unit = "year"
      } else if (rawUnit === "week" || rawUnit === "wk" || rawUnit === "周") {
        unit = "week"
      } else if (rawUnit === "day" || rawUnit === "天") {
        unit = "day"
      }
      result.cycle = { unit, interval: 1 }
      result.matchedFields.push(`price:${result.currency}${amount}/${unit}`)
    }
  }

  return result
}
