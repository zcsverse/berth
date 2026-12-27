import { describe, expect, it } from "vitest"
import {
  browserAddressParts,
  looksLikeBrowserUrl,
  nextPlacementSeq,
  normalizeBrowserUrl,
  openBrowserTab,
  reduceBrowserDownloadEvent,
  updateBrowserTabMeta,
  type BrowserDownloadEvent,
} from "./browser-actions"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"

describe("browser actions", () => {
  it("摆放序号严格递增，且不小于毫秒时间底（界面重载后仍比后端记录的新）", () => {
    const before = Date.now() * 1000
    const first = nextPlacementSeq()
    const second = nextPlacementSeq()
    expect(first).toBeGreaterThanOrEqual(before)
    expect(second).toBeGreaterThan(first)
    expect(Number.isSafeInteger(second)).toBe(true)
  })

  it("normalizes urls, local ports, domains, and search queries", () => {
    expect(normalizeBrowserUrl(":3000")).toBe("http://localhost:3000")
    expect(normalizeBrowserUrl("localhost:5173/app")).toBe(
      "http://localhost:5173/app"
    )
    expect(normalizeBrowserUrl("github.com/tauri-apps")).toBe(
      "https://github.com/tauri-apps"
    )
    expect(normalizeBrowserUrl("rust tokio")).toBe(
      "https://www.google.com/search?q=rust%20tokio"
    )
  })

  it("detects urls and local ports in the new-tab input", () => {
    expect(looksLikeBrowserUrl("https://example.com")).toBe(true)
    expect(looksLikeBrowserUrl(":3000")).toBe(true)
    expect(looksLikeBrowserUrl("localhost:8080/docs")).toBe(true)
    expect(looksLikeBrowserUrl("notes.md")).toBe(false)
  })

  it("opens and updates a browser tab in the workspace file store", () => {
    const id = openBrowserTab("https://example.com/docs")
    const created = useWorkspaceFileStore
      .getState()
      .fileTabs.find((tab) => tab.id === id)
    expect(created?.kind).toBe("browser")
    expect(created?.title).toBe("example.com")

    updateBrowserTabMeta(id, {
      title: "Example Docs",
      url: "https://example.com/docs/v2",
    })
    const updated = useWorkspaceFileStore
      .getState()
      .fileTabs.find((tab) => tab.id === id)
    expect(updated?.title).toBe("Example Docs")
    expect(updated?.kind === "browser" ? updated.url : "").toBe(
      "https://example.com/docs/v2"
    )
  })

  it("reuses a backend-assigned tab id instead of inserting a duplicate", () => {
    const id = "browser:agent-1-1"
    expect(openBrowserTab("https://example.com", { id })).toBe(id)
    expect(openBrowserTab("https://example.com", { id })).toBe(id)
    const matches = useWorkspaceFileStore
      .getState()
      .fileTabs.filter((tab) => tab.id === id)
    expect(matches).toHaveLength(1)
  })

  it("reduces browser://download events per tab and preserves path/fileName", () => {
    const started: BrowserDownloadEvent = {
      tabId: "browser:tab-1",
      id: "dl-1",
      fileName: "report.pdf",
      path: "/tmp/Downloads/report.pdf",
      state: "started",
    }
    const afterStart = reduceBrowserDownloadEvent(
      null,
      started,
      "browser:tab-1"
    )
    expect(afterStart).toEqual(started)

    // 其他 Tab 的下载事件不影响当前 Tab
    const ignored = reduceBrowserDownloadEvent(
      afterStart,
      {
        tabId: "browser:tab-2",
        id: "dl-2",
        fileName: "other.zip",
        path: "/tmp/Downloads/other.zip",
        state: "completed",
      },
      "browser:tab-1"
    )
    expect(ignored).toBe(afterStart)

    // Finished 事件缺少 path 时保留同 id 的 started 路径
    const completed = reduceBrowserDownloadEvent(
      afterStart,
      {
        tabId: "browser:tab-1",
        id: "dl-1",
        fileName: "report.pdf",
        path: null,
        state: "completed",
      },
      "browser:tab-1"
    )
    expect(completed).toEqual({
      tabId: "browser:tab-1",
      id: "dl-1",
      fileName: "report.pdf",
      path: "/tmp/Downloads/report.pdf",
      state: "completed",
    })

    const failed = reduceBrowserDownloadEvent(
      completed,
      {
        tabId: "browser:tab-1",
        id: "dl-3",
        fileName: "   ",
        path: null,
        state: "failed",
      },
      "browser:tab-1"
    )
    expect(failed?.fileName).toBe("download")
    expect(failed?.state).toBe("failed")
  })
})

describe("browserAddressParts", () => {
  it("省掉协议、分出域名，只提醒传到别的机器上的明文网页", () => {
    expect(browserAddressParts("https://a.com/")).toEqual({
      host: "a.com",
      rest: "",
      insecure: false,
    })
    expect(browserAddressParts("http://a.com:8080/x?y#z")).toEqual({
      host: "a.com:8080",
      rest: "/x?y#z",
      insecure: true,
    })
    expect(browserAddressParts("http://localhost:3000/")?.insecure).toBe(false)
    expect(browserAddressParts("http://127.0.0.1:3000/")?.insecure).toBe(false)
    // 冒充本机的域名照样提醒
    expect(browserAddressParts("http://127.0.0.1.evil.com/")?.insecure).toBe(
      true
    )
    expect(browserAddressParts("about:blank")).toBeNull()
    expect(browserAddressParts("随便写的")).toBeNull()
  })
})
