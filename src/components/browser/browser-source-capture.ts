"use client"

import { getTransport } from "@/lib/transport"
import { normalizeNoteFolder } from "@/lib/hub-knowledge"
import {
  browserAction,
  type BrowserActionRequest,
  type BrowserArticleImage,
  type BrowserExtractedArticle,
  type BrowserFetchImageResult,
  type BrowserNavState,
} from "./browser-actions"

/** 抓图最大并发数（与后端回退策略保持一致）。 */
export const IMAGE_FETCH_CONCURRENCY = 4

export type ConflictPolicy = "conflict" | "save_as_new" | "update"

export interface CapturedImageInput {
  src: string
  alt?: string
  contentType?: string
  base64?: string
  error?: string
}

export interface CaptureWebSourceRequest {
  url: string
  canonicalUrl?: string | null
  title: string
  author?: string | null
  published?: string | null
  siteName?: string | null
  capturedAt?: string | null
  markdown: string
  cleanHtml?: string | null
  navigationRevision?: number | null
  tabId?: string | null
  images?: CapturedImageInput[]
  folder?: string | null
  archiveOriginal?: boolean
  downloadImages?: boolean
  deduplicate?: boolean
  noteId?: string | null
  baseRev?: number | null
  onConflict?: ConflictPolicy | null
}

export interface FailedImage {
  src: string
  reason: string
}

export interface CaptureWebSourceResult {
  status: "saved" | "partial" | "conflict" | "unchanged" | string
  sourceId?: string
  contentRef?: string
  title: string
  folder?: string
  dedupStatus: string
  existingSourceId?: string
  existingRev?: number
  imagesTotal: number
  imagesSucceeded: number
  failedImages: FailedImage[]
  archivePath?: string
  localAttachmentsOnly: boolean
  warnings: string[]
}

/** 采集期间检测到页面跳转时抛出的受控错误，防止把旧页内容存错。 */
export class BrowserPageChangedError extends Error {
  readonly code = "PAGE_CHANGED" as const
  readonly expectedUrl: string
  readonly actualUrl: string

  constructor(expectedUrl: string, actualUrl: string) {
    super(`Page changed during capture: ${expectedUrl} -> ${actualUrl}`)
    this.name = "BrowserPageChangedError"
    this.expectedUrl = expectedUrl
    this.actualUrl = actualUrl
  }
}

export interface CaptureBrowserSourceOptions {
  tabId: string
  folder?: string | null
  downloadImages: boolean
  archiveOriginal: boolean
  onConflict?: ConflictPolicy
  noteId?: string
  baseRev?: number
  /** 当 `nav_state` 未返回 `url` 时，用于兜底比对当前 Tab 地址。 */
  getCurrentUrl?: () => string | null | undefined
  /** 冲突重试时复用已采集的请求载荷，避免重复提取正文与抓图。 */
  preparedRequest?: CaptureWebSourceRequest
}

export interface CaptureBrowserSourceDeps {
  browserAction?: <T = unknown>(args: BrowserActionRequest) => Promise<T>
  captureWebSource?: (
    request: CaptureWebSourceRequest
  ) => Promise<CaptureWebSourceResult>
}

export interface CaptureBrowserSourceOutcome {
  result: CaptureWebSourceResult
  request: CaptureWebSourceRequest
}

/** 调用后端 `capture_web_source` 路由将已提取网页归档到知识库。 */
export async function captureWebSource(
  request: CaptureWebSourceRequest
): Promise<CaptureWebSourceResult> {
  return getTransport().call<CaptureWebSourceResult>("capture_web_source", {
    request,
  })
}

function normalizeUrlForCompare(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  const withoutHash = trimmed.split("#")[0] ?? trimmed
  return withoutHash.replace(/\/+$/, "")
}

async function fetchImagesWithConcurrency(
  tabId: string,
  images: readonly BrowserArticleImage[],
  runAction: <T = unknown>(args: BrowserActionRequest) => Promise<T>,
  concurrency = IMAGE_FETCH_CONCURRENCY
): Promise<CapturedImageInput[]> {
  if (images.length === 0) return []
  const results = new Array<CapturedImageInput>(images.length)
  let cursor = 0
  const workerCount = Math.min(Math.max(1, concurrency), images.length)

  const worker = async () => {
    while (cursor < images.length) {
      const idx = cursor++
      const img = images[idx]
      const alt = img.alt?.trim() || undefined
      try {
        const fetched = await runAction<BrowserFetchImageResult>({
          action: "fetch_image",
          tabId,
          url: img.src,
        })
        if (fetched && fetched.ok) {
          results[idx] = {
            src: img.src,
            ...(alt ? { alt } : {}),
            contentType: fetched.contentType,
            base64: fetched.base64,
          }
        } else {
          results[idx] = {
            src: img.src,
            ...(alt ? { alt } : {}),
            error: fetched?.error || "Image fetch failed",
          }
        }
      } catch (err) {
        results[idx] = {
          src: img.src,
          ...(alt ? { alt } : {}),
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

/**
 * 编排浏览器页面采集并归档到知识库（全程 0 模型调用）：
 * 1. `extract_article` 提取正文与元信息；
 * 2. 可选并发抓取图片（上限 4），失败项保留 `error`；
 * 3. `nav_state` 复核当前页面是否跳转，防止存错文章；
 * 4. `capture_web_source` 完成落盘与入库。
 */
export async function captureBrowserTabToSource(
  options: CaptureBrowserSourceOptions,
  deps: CaptureBrowserSourceDeps = {}
): Promise<CaptureBrowserSourceOutcome> {
  const runAction = deps.browserAction ?? browserAction
  const submitCapture = deps.captureWebSource ?? captureWebSource
  const normalizedFolder = normalizeNoteFolder(options.folder)

  if (options.preparedRequest) {
    const retryRequest: CaptureWebSourceRequest = {
      ...options.preparedRequest,
      folder: normalizedFolder,
      ...(options.onConflict ? { onConflict: options.onConflict } : {}),
      ...(options.noteId ? { noteId: options.noteId } : {}),
      ...(typeof options.baseRev === "number"
        ? { baseRev: options.baseRev }
        : {}),
    }
    const result = await submitCapture(retryRequest)
    return { result, request: retryRequest }
  }

  // 1. 提取当前页正文
  const article = await runAction<BrowserExtractedArticle>({
    action: "extract_article",
    tabId: options.tabId,
    includeCleanHtml: options.archiveOriginal,
  })

  const extractedUrl = (article.url || "").trim()
  const extractedRevision = article.navigationRevision

  // 2. 并发抓取图片（上限 4），失败项保留 error
  const images =
    options.downloadImages && article.images.length > 0
      ? await fetchImagesWithConcurrency(
          options.tabId,
          article.images,
          runAction
        )
      : []

  // 3. 抓图完成后调 nav_state 复核页面是否变化，防止存错文章
  const navState = await runAction<BrowserNavState>({
    action: "nav_state",
    tabId: options.tabId,
  })
  if (
    typeof navState?.navigationRevision === "number" &&
    typeof extractedRevision === "number" &&
    navState.navigationRevision !== extractedRevision
  ) {
    throw new BrowserPageChangedError(
      extractedUrl,
      (navState.url || options.getCurrentUrl?.() || "").trim()
    )
  }
  const latestUrl = (
    (typeof navState?.url === "string" && navState.url.trim()) ||
    options.getCurrentUrl?.()?.trim() ||
    ""
  ).trim()
  if (
    extractedUrl &&
    latestUrl &&
    normalizeUrlForCompare(latestUrl) !== normalizeUrlForCompare(extractedUrl)
  ) {
    throw new BrowserPageChangedError(extractedUrl, latestUrl)
  }

  // 4. 组装请求并入库
  const request: CaptureWebSourceRequest = {
    url: extractedUrl,
    canonicalUrl: article.canonicalUrl ?? null,
    title: (article.title || extractedUrl).trim(),
    author: article.author ?? null,
    published: article.published ?? null,
    siteName: article.siteName ?? null,
    capturedAt: article.capturedAt ?? null,
    markdown: article.markdown,
    cleanHtml: options.archiveOriginal ? (article.cleanHtml ?? null) : null,
    navigationRevision: extractedRevision,
    tabId: options.tabId,
    images,
    folder: normalizedFolder,
    archiveOriginal: options.archiveOriginal,
    downloadImages: options.downloadImages,
    deduplicate: true,
    ...(options.onConflict ? { onConflict: options.onConflict } : {}),
    ...(options.noteId ? { noteId: options.noteId } : {}),
    ...(typeof options.baseRev === "number"
      ? { baseRev: options.baseRev }
      : {}),
  }

  const result = await submitCapture(request)
  return { result, request }
}
