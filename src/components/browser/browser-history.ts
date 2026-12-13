"use client"

/**
 * 浏览器地址栏本地访问历史：使用 localStorage 持久化最近 200 条记录，
 * 按 URL 去重并按访问时间倒序排列，供地址栏输入模糊补全使用。
 */

export const BROWSER_HISTORY_STORAGE_KEY = "berth.browser.history.v1"
export const MAX_BROWSER_HISTORY = 200

export interface BrowserHistoryEntry {
  url: string
  title: string
  visitedAt: number
}

function getStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null
    return window.localStorage
  } catch {
    return null
  }
}

function isTrackableUrl(raw: string): boolean {
  return /^https?:\/\//i.test(raw)
}

/** 读取本地浏览器访问历史（已按 visitedAt 倒序）。 */
export function readBrowserHistory(): BrowserHistoryEntry[] {
  const storage = getStorage()
  if (!storage) return []
  try {
    const raw = storage.getItem(BROWSER_HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is BrowserHistoryEntry =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as BrowserHistoryEntry).url === "string" &&
          typeof (item as BrowserHistoryEntry).title === "string" &&
          typeof (item as BrowserHistoryEntry).visitedAt === "number"
      )
      .sort((a, b) => b.visitedAt - a.visitedAt)
      .slice(0, MAX_BROWSER_HISTORY)
  } catch {
    return []
  }
}

function writeBrowserHistory(entries: BrowserHistoryEntry[]): void {
  const storage = getStorage()
  if (!storage) return
  try {
    storage.setItem(BROWSER_HISTORY_STORAGE_KEY, JSON.stringify(entries))
  } catch {
    // 忽略配额或隐私模式写入失败
  }
}

/** 记录一次页面访问：按 URL 去重、更新标题与时间、保留最近 200 条。 */
export function recordBrowserHistory(
  rawUrl: string,
  rawTitle?: string,
  visitedAt = Date.now()
): BrowserHistoryEntry[] {
  const url = rawUrl.trim()
  if (!isTrackableUrl(url)) {
    return readBrowserHistory()
  }
  const existing = readBrowserHistory()
  const prev = existing.find((item) => item.url === url)
  const trimmedTitle = rawTitle?.trim() || ""
  const title = trimmedTitle || prev?.title || url
  const next: BrowserHistoryEntry[] = [
    { url, title, visitedAt },
    ...existing.filter((item) => item.url !== url),
  ]
    .sort((a, b) => b.visitedAt - a.visitedAt)
    .slice(0, MAX_BROWSER_HISTORY)
  writeBrowserHistory(next)
  return next
}

/** 在本地历史中按关键词模糊检索，空查询返回最近访问记录。 */
export function searchBrowserHistory(
  query: string,
  limit = 8
): BrowserHistoryEntry[] {
  if (limit <= 0) return []
  const entries = readBrowserHistory()
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)
  if (tokens.length === 0) {
    return entries.slice(0, limit)
  }

  const scored: { entry: BrowserHistoryEntry; score: number }[] = []
  for (const entry of entries) {
    const urlLower = entry.url.toLowerCase()
    const titleLower = entry.title.toLowerCase()
    let matched = true
    let score = 0
    for (const token of tokens) {
      const urlIdx = urlLower.indexOf(token)
      const titleIdx = titleLower.indexOf(token)
      if (urlIdx === -1 && titleIdx === -1) {
        matched = false
        break
      }
      if (titleIdx === 0 || urlIdx === 0) {
        score += 4
      } else if (titleIdx > 0) {
        score += 3
      } else if (urlIdx > 0) {
        score += 2
      }
    }
    if (matched) {
      scored.push({ entry, score })
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return b.entry.visitedAt - a.entry.visitedAt
  })

  return scored.slice(0, limit).map((item) => item.entry)
}

/** 清空本地浏览器历史记录。 */
export function clearBrowserHistory(): void {
  const storage = getStorage()
  if (!storage) return
  try {
    storage.removeItem(BROWSER_HISTORY_STORAGE_KEY)
  } catch {
    // ignore
  }
}
