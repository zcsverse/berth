import { beforeEach, describe, expect, it } from "vitest"
import {
  BROWSER_HISTORY_STORAGE_KEY,
  MAX_BROWSER_HISTORY,
  clearBrowserHistory,
  readBrowserHistory,
  recordBrowserHistory,
  searchBrowserHistory,
} from "./browser-history"

describe("browser history", () => {
  beforeEach(() => {
    clearBrowserHistory()
  })

  it("按 URL 去重并按访问时间倒序持久化", () => {
    recordBrowserHistory("https://example.com/a", "Page A", 1000)
    recordBrowserHistory("https://example.com/b", "Page B", 2000)
    recordBrowserHistory("https://example.com/a", "Page A Updated", 3000)

    const items = readBrowserHistory()
    expect(items).toHaveLength(2)
    expect(items[0]).toEqual({
      url: "https://example.com/a",
      title: "Page A Updated",
      visitedAt: 3000,
    })
    expect(items[1]).toEqual({
      url: "https://example.com/b",
      title: "Page B",
      visitedAt: 2000,
    })
  })

  it("新标题为空时保留已有标题，且忽略非 http(s) 地址", () => {
    recordBrowserHistory("https://docs.rs", "Docs.rs", 1000)
    recordBrowserHistory("https://docs.rs", "", 2000)
    recordBrowserHistory("about:blank", "Blank", 3000)
    recordBrowserHistory("javascript:alert(1)", "XSS", 4000)

    const items = readBrowserHistory()
    expect(items).toHaveLength(1)
    expect(items[0].title).toBe("Docs.rs")
    expect(items[0].visitedAt).toBe(2000)
  })

  it("最多保留最近 200 条历史记录", () => {
    for (let i = 1; i <= MAX_BROWSER_HISTORY + 15; i += 1) {
      recordBrowserHistory(`https://example.com/p/${i}`, `Page ${i}`, i * 10)
    }
    const items = readBrowserHistory()
    expect(items).toHaveLength(MAX_BROWSER_HISTORY)
    expect(items[0].url).toBe(
      `https://example.com/p/${MAX_BROWSER_HISTORY + 15}`
    )
    expect(items[items.length - 1].url).toBe("https://example.com/p/16")
  })

  it("支持按关键词模糊匹配标题与 URL，空查询返回最近记录", () => {
    recordBrowserHistory("https://github.com/tauri-apps/tauri", "Tauri", 1000)
    recordBrowserHistory("https://www.bilibili.com/video/BV1", "B站视频", 2000)
    recordBrowserHistory(
      "https://github.com/zcsverse/berth",
      "Berth Workspace",
      3000
    )

    expect(searchBrowserHistory("", 2).map((i) => i.url)).toEqual([
      "https://github.com/zcsverse/berth",
      "https://www.bilibili.com/video/BV1",
    ])

    const gh = searchBrowserHistory("github tauri", 5)
    expect(gh).toHaveLength(1)
    expect(gh[0].url).toBe("https://github.com/tauri-apps/tauri")

    const byTitle = searchBrowserHistory("berth", 5)
    expect(byTitle).toHaveLength(1)
    expect(byTitle[0].title).toBe("Berth Workspace")
  })

  it("localStorage 损坏时优雅降级为空数组", () => {
    window.localStorage.setItem(BROWSER_HISTORY_STORAGE_KEY, "{not-json")
    expect(readBrowserHistory()).toEqual([])
  })
})
