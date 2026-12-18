import { describe, expect, it, vi } from "vitest"
import type {
  BrowserActionRequest,
  BrowserExtractedArticle,
  BrowserFetchImageResult,
} from "./browser-actions"
import {
  BrowserPageChangedError,
  captureBrowserTabToSource,
  type CaptureWebSourceRequest,
  type CaptureWebSourceResult,
} from "./browser-source-capture"

function makeArticle(
  overrides: Partial<BrowserExtractedArticle> = {}
): BrowserExtractedArticle {
  return {
    tabId: "browser:tab-1",
    url: "https://example.com/posts/rust-guide",
    canonicalUrl: "https://example.com/posts/rust-guide",
    navigationRevision: 5,
    title: "Rust Guide",
    author: "Alice",
    published: "2026-12-01",
    siteName: "Example",
    capturedAt: "2026-12-17T06:00:00.000Z",
    markdown:
      "# Rust Guide\n\n![a](https://cdn.example.com/a.png)\n![b](https://cdn.example.com/b.jpg)",
    cleanHtml: "<article><h1>Rust Guide</h1></article>",
    images: [
      { src: "https://cdn.example.com/a.png", alt: "图 A" },
      { src: "https://cdn.example.com/b.jpg", alt: "图 B" },
    ],
    outline: [{ label: "Rust Guide", level: 1, line: 1 }],
    selection: null,
    textLength: 80,
    ...overrides,
  }
}

function makeSavedResult(
  overrides: Partial<CaptureWebSourceResult> = {}
): CaptureWebSourceResult {
  return {
    status: "saved",
    sourceId: "note_123",
    contentRef: "knowledge:note_123",
    title: "Rust Guide",
    folder: "学习路线/来源",
    dedupStatus: "new",
    imagesTotal: 2,
    imagesSucceeded: 2,
    failedImages: [],
    archivePath: "/tmp/original.html",
    localAttachmentsOnly: false,
    warnings: [],
    ...overrides,
  }
}

describe("captureBrowserTabToSource", () => {
  it("正常双图采集：提取正文、抓取双图、复核 nav_state 并提交 capture_web_source", async () => {
    const article = makeArticle()
    const runAction = vi.fn(async (args: BrowserActionRequest) => {
      if (args.action === "extract_article") return article
      if (args.action === "fetch_image") {
        if (args.url === "https://cdn.example.com/a.png") {
          return {
            ok: true,
            contentType: "image/png",
            base64: "QUFB",
            byteLength: 3,
          } satisfies BrowserFetchImageResult
        }
        return {
          ok: true,
          contentType: "image/jpeg",
          base64: "QkJC",
          byteLength: 3,
        } satisfies BrowserFetchImageResult
      }
      if (args.action === "nav_state") {
        return {
          canGoBack: true,
          canGoForward: false,
          isLoading: false,
          url: "https://example.com/posts/rust-guide",
          navigationRevision: 5,
        }
      }
      throw new Error(`unexpected action: ${args.action}`)
    })
    const submitCapture = vi.fn(async (req: CaptureWebSourceRequest) =>
      makeSavedResult({ folder: req.folder ?? undefined })
    )

    const outcome = await captureBrowserTabToSource(
      {
        tabId: "browser:tab-1",
        folder: " /学习路线 / 来源/ ",
        downloadImages: true,
        archiveOriginal: true,
      },
      {
        browserAction: runAction as <T = unknown>(
          args: BrowserActionRequest
        ) => Promise<T>,
        captureWebSource: submitCapture,
      }
    )

    expect(runAction).toHaveBeenCalledWith({
      action: "extract_article",
      tabId: "browser:tab-1",
      includeCleanHtml: true,
    })
    expect(runAction).toHaveBeenCalledWith({
      action: "nav_state",
      tabId: "browser:tab-1",
    })
    expect(submitCapture).toHaveBeenCalledTimes(1)
    expect(submitCapture).toHaveBeenCalledWith({
      url: "https://example.com/posts/rust-guide",
      canonicalUrl: "https://example.com/posts/rust-guide",
      title: "Rust Guide",
      author: "Alice",
      published: "2026-12-01",
      siteName: "Example",
      capturedAt: "2026-12-17T06:00:00.000Z",
      markdown: article.markdown,
      cleanHtml: "<article><h1>Rust Guide</h1></article>",
      navigationRevision: 5,
      tabId: "browser:tab-1",
      images: [
        {
          src: "https://cdn.example.com/a.png",
          alt: "图 A",
          contentType: "image/png",
          base64: "QUFB",
        },
        {
          src: "https://cdn.example.com/b.jpg",
          alt: "图 B",
          contentType: "image/jpeg",
          base64: "QkJC",
        },
      ],
      folder: "学习路线/来源",
      archiveOriginal: true,
      downloadImages: true,
      deduplicate: true,
    })
    expect(outcome.result.status).toBe("saved")
  })

  it("部分图失败时保留 error 字段，且并发抓图不超过 4", async () => {
    const sixImages = Array.from({ length: 6 }, (_, idx) => ({
      src: `https://cdn.example.com/img-${idx}.png`,
      alt: `img ${idx}`,
    }))
    const article = makeArticle({ images: sixImages })

    let activeFetches = 0
    let maxConcurrency = 0
    const runAction = vi.fn(async (args: BrowserActionRequest) => {
      if (args.action === "extract_article") return article
      if (args.action === "fetch_image") {
        activeFetches += 1
        maxConcurrency = Math.max(maxConcurrency, activeFetches)
        await new Promise((resolve) => setTimeout(resolve, 10))
        activeFetches -= 1

        if (args.url === "https://cdn.example.com/img-1.png") {
          return {
            ok: false,
            error: "HTTP 403",
          } satisfies BrowserFetchImageResult
        }
        if (args.url === "https://cdn.example.com/img-3.png") {
          throw new Error("timeout")
        }
        return {
          ok: true,
          contentType: "image/png",
          base64: "AAAA",
          byteLength: 3,
        } satisfies BrowserFetchImageResult
      }
      if (args.action === "nav_state") {
        return {
          canGoBack: false,
          canGoForward: false,
          isLoading: false,
          url: article.url,
          navigationRevision: article.navigationRevision,
        }
      }
      return {}
    })
    const submitCapture = vi.fn<
      (req: CaptureWebSourceRequest) => Promise<CaptureWebSourceResult>
    >(async () =>
      makeSavedResult({
        status: "partial",
        imagesTotal: 6,
        imagesSucceeded: 4,
        failedImages: [
          { src: "https://cdn.example.com/img-1.png", reason: "HTTP 403" },
          { src: "https://cdn.example.com/img-3.png", reason: "timeout" },
        ],
      })
    )

    const outcome = await captureBrowserTabToSource(
      {
        tabId: "browser:tab-1",
        downloadImages: true,
        archiveOriginal: false,
      },
      {
        browserAction: runAction as <T = unknown>(
          args: BrowserActionRequest
        ) => Promise<T>,
        captureWebSource: submitCapture,
      }
    )

    expect(maxConcurrency).toBeLessThanOrEqual(4)
    const sentReq = submitCapture.mock.calls[0][0]
    expect(sentReq.cleanHtml).toBeNull()
    expect(sentReq.images).toHaveLength(6)
    expect(sentReq.images?.[1]).toEqual({
      src: "https://cdn.example.com/img-1.png",
      alt: "img 1",
      error: "HTTP 403",
    })
    expect(sentReq.images?.[3]).toEqual({
      src: "https://cdn.example.com/img-3.png",
      alt: "img 3",
      error: "timeout",
    })
    expect(outcome.result.status).toBe("partial")
  })

  it("抓图完成后检测到页面切换则中止并抛出 BrowserPageChangedError，不调用后端入库", async () => {
    const article = makeArticle()
    const runAction = vi.fn(async (args: BrowserActionRequest) => {
      if (args.action === "extract_article") return article
      if (args.action === "fetch_image") {
        return {
          ok: true,
          contentType: "image/png",
          base64: "AAAA",
          byteLength: 3,
        } satisfies BrowserFetchImageResult
      }
      if (args.action === "nav_state") {
        return {
          canGoBack: true,
          canGoForward: false,
          isLoading: false,
          url: "https://example.com/posts/another-page",
        }
      }
      return {}
    })
    const submitCapture = vi.fn(async () => makeSavedResult())

    await expect(
      captureBrowserTabToSource(
        {
          tabId: "browser:tab-1",
          downloadImages: true,
          archiveOriginal: true,
        },
        {
          browserAction: runAction as <T = unknown>(
            args: BrowserActionRequest
          ) => Promise<T>,
          captureWebSource: submitCapture,
        }
      )
    ).rejects.toBeInstanceOf(BrowserPageChangedError)

    expect(submitCapture).not.toHaveBeenCalled()
  })

  it("conflict 后支持复用载荷重试 save_as_new 与 update（携带 noteId 与 baseRev）", async () => {
    const article = makeArticle({ images: [] })
    const runAction = vi.fn(async (args: BrowserActionRequest) => {
      if (args.action === "extract_article") return article
      if (args.action === "nav_state") {
        return {
          canGoBack: false,
          canGoForward: false,
          isLoading: false,
          url: article.url,
          navigationRevision: article.navigationRevision,
        }
      }
      return {}
    })

    const submitCapture = vi
      .fn<(req: CaptureWebSourceRequest) => Promise<CaptureWebSourceResult>>()
      .mockResolvedValueOnce({
        status: "conflict",
        title: "Rust Guide",
        dedupStatus: "changed",
        existingSourceId: "note_existing",
        existingRev: 7,
        imagesTotal: 0,
        imagesSucceeded: 0,
        failedImages: [],
        localAttachmentsOnly: false,
        warnings: ["已有同源笔记"],
      })
      .mockResolvedValueOnce(
        makeSavedResult({
          sourceId: "note_new_copy",
          dedupStatus: "saved_as_new",
        })
      )
      .mockResolvedValueOnce(
        makeSavedResult({
          sourceId: "note_existing",
          dedupStatus: "updated",
        })
      )

    const deps = {
      browserAction: runAction as <T = unknown>(
        args: BrowserActionRequest
      ) => Promise<T>,
      captureWebSource: submitCapture,
    }

    // 首次提交返回 conflict
    const first = await captureBrowserTabToSource(
      {
        tabId: "browser:tab-1",
        folder: "学习路线",
        downloadImages: false,
        archiveOriginal: true,
      },
      deps
    )
    expect(first.result.status).toBe("conflict")
    expect(runAction).toHaveBeenCalledTimes(2)

    // 选择「另存为新版本」：复用 preparedRequest，不再重复提取页面
    const saveAsNew = await captureBrowserTabToSource(
      {
        tabId: "browser:tab-1",
        folder: "学习路线",
        downloadImages: false,
        archiveOriginal: true,
        preparedRequest: first.request,
        onConflict: "save_as_new",
      },
      deps
    )
    expect(saveAsNew.result.dedupStatus).toBe("saved_as_new")
    expect(submitCapture).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        onConflict: "save_as_new",
        folder: "学习路线",
      })
    )
    expect(runAction).toHaveBeenCalledTimes(2)

    // 选择「更新原笔记」：携带 noteId 与 baseRev
    const updated = await captureBrowserTabToSource(
      {
        tabId: "browser:tab-1",
        folder: "学习路线",
        downloadImages: false,
        archiveOriginal: true,
        preparedRequest: first.request,
        onConflict: "update",
        noteId: first.result.existingSourceId,
        baseRev: first.result.existingRev,
      },
      deps
    )
    expect(updated.result.dedupStatus).toBe("updated")
    expect(submitCapture).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        onConflict: "update",
        noteId: "note_existing",
        baseRev: 7,
      })
    )
    expect(runAction).toHaveBeenCalledTimes(2)
  })
})
