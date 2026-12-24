import { getTransport, isDesktop } from "@/lib/transport"
import { isRemoteBrowser } from "@/lib/transport/detect"
import { deviceOf } from "@/lib/transport/device"

const MAX_LOCAL_RANGE_BYTES = 256 * 1024
// 远程浏览器把读过的块存进 Cache Storage：同一版本（长度、修改时间、文件 id 都没变）刷新后再打开
// 不再下载。打开时删掉同一文件其他版本的块；总块数超过上限时丢最早存的。
const RANGE_CACHE = "berth-pdf-ranges"
const RANGE_CACHE_ENTRIES = 2048

export interface PdfFileRef {
  rootPath: string
  path: string
}

export type PdfSource =
  | {
      kind: "url"
      url: string
      length: number
      sourceVersion: string
      close(): Promise<void>
    }
  | {
      kind: "data"
      data: Uint8Array
      length: number
      sourceVersion: string
      close(): Promise<void>
    }
  | {
      kind: "range"
      length: number
      sourceVersion: string
      read(begin: number, end: number, signal: AbortSignal): Promise<Uint8Array>
      close(): Promise<void>
    }

/** Normalize binary invoke payloads into a Uint8Array for PDF.js. */
function coercePdfRangeBytes(result: unknown): Uint8Array {
  if (result instanceof Uint8Array) return result
  if (result instanceof ArrayBuffer) return new Uint8Array(result)
  if (ArrayBuffer.isView(result)) {
    const view = result as ArrayBufferView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  if (Array.isArray(result)) return Uint8Array.from(result as number[])
  throw new Error(
    `Unexpected PDF range payload type: ${Object.prototype.toString.call(result)}`
  )
}

const fileCacheUrl = (file: PdfFileRef) =>
  new URL(
    `/__berth/pdf-cache/${encodeURIComponent(file.rootPath)}/${encodeURIComponent(file.path)}/`,
    location.href
  ).href

async function openRangeCache(
  file: PdfFileRef,
  version: string
): Promise<Cache | null> {
  if (!isRemoteBrowser() || typeof caches === "undefined") return null
  try {
    const cache = await caches.open(RANGE_CACHE)
    const prefix = fileCacheUrl(file)
    const current = `${prefix}${encodeURIComponent(version)}/`
    const keys = await cache.keys()
    const stale = keys.filter(
      (key) => key.url.startsWith(prefix) && !key.url.startsWith(current)
    )
    const kept = keys.filter((key) => !stale.includes(key))
    for (const key of [...stale, ...kept.slice(0, -RANGE_CACHE_ENTRIES)])
      await cache.delete(key)
    return cache
  } catch {
    return null
  }
}

/** 文件当前的版本（长度、修改时间、文件 id），与打开时的 `sourceVersion` 同一种写法。 */
export async function readPdfSourceVersion(file: PdfFileRef): Promise<string> {
  const source = await openPdfSource(file)
  await source.close()
  return source.sourceVersion
}

async function openLocalRangeSource(file: PdfFileRef): Promise<PdfSource> {
  const transport = getTransport()
  const opened = await transport.call<{
    sourceId: string
    length: number
    sourceVersion: string
  }>("open_local_pdf_source", {
    rootPath: file.rootPath,
    path: file.path,
  })
  // 对方设备的 PDF：open 靠参数里的设备路径路由过去，后续调用只带 sourceId，要显式发给同一台设备
  const options = { device: deviceOf(file.rootPath) }
  const length = opened.length
  if (!Number.isFinite(length) || length <= 0) {
    await transport
      .call("close_local_pdf_source", { sourceId: opened.sourceId }, options)
      .catch(() => undefined)
    throw new Error(`Invalid PDF length: ${length}`)
  }
  const MAX_LOCAL_BYTES = 80 * 1024 * 1024
  if (length > MAX_LOCAL_BYTES) {
    await transport
      .call("close_local_pdf_source", { sourceId: opened.sourceId }, options)
      .catch(() => undefined)
    throw new Error(
      `PDF is too large to preview in-app (${length} bytes). Open externally instead.`
    )
  }
  const cache = await openRangeCache(file, opened.sourceVersion)
  const versionUrl = `${fileCacheUrl(file)}${encodeURIComponent(opened.sourceVersion)}/`
  const readChunk = async (begin: number, end: number, signal: AbortSignal) => {
    const url = `${versionUrl}${begin}-${end}`
    const stored = await cache?.match(url).catch(() => undefined)
    if (stored) return new Uint8Array(await stored.arrayBuffer())
    const chunk = coercePdfRangeBytes(
      await transport.call(
        "read_local_pdf_range",
        { sourceId: opened.sourceId, begin, end },
        { ...options, signal }
      )
    )
    if (chunk.byteLength === end - begin)
      void cache?.put(url, new Response(chunk.slice())).catch(() => undefined)
    return chunk
  }
  return {
    kind: "range",
    length,
    sourceVersion: opened.sourceVersion,
    async read(begin, end, signal) {
      // 分块并发请求：远程浏览器每次往返都有网络延迟，串行读时等待按块数累加
      if (signal.aborted) throw new DOMException("Aborted", "AbortError")
      const bytes = new Uint8Array(end - begin)
      const chunks: Promise<void>[] = []
      for (
        let chunkBegin = begin;
        chunkBegin < end;
        chunkBegin += MAX_LOCAL_RANGE_BYTES
      ) {
        const chunkEnd = Math.min(chunkBegin + MAX_LOCAL_RANGE_BYTES, end)
        chunks.push(
          readChunk(chunkBegin, chunkEnd, signal).then((chunk) => {
            if (signal.aborted) throw new DOMException("Aborted", "AbortError")
            if (chunk.byteLength !== chunkEnd - chunkBegin) {
              throw new Error(
                `PDF range size mismatch: expected ${chunkEnd - chunkBegin}, got ${chunk.byteLength}`
              )
            }
            bytes.set(chunk, chunkBegin - begin)
          })
        )
      }
      await Promise.all(chunks)
      return bytes
    },
    async close() {
      await transport
        .call("close_local_pdf_source", { sourceId: opened.sourceId }, options)
        .catch(() => undefined)
    },
  }
}

export async function openPdfSource(file: PdfFileRef): Promise<PdfSource> {
  if (!isDesktop()) {
    throw new Error("PDF preview requires the Berth desktop app")
  }
  return openLocalRangeSource(file)
}
