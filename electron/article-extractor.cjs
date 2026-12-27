"use strict"

const crypto = require("node:crypto")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { buildExtractArticleScript } = require("./article-extractor-bundle.cjs")

const DEFAULT_IMAGE_MAX_BYTES = 20 * 1024 * 1024
const DEFAULT_IMAGE_TIMEOUT_MS = 10_000
// 允许临时文件模式时，超过 512 KiB 的图片落盘传输以避开帧上限
const TEMP_FILE_THRESHOLD_BYTES = 512 * 1024
const DATA_IMAGE_RE = /^data:(image\/[a-zA-Z0-9.+-]+)((?:;[^,]*)*),(.*)$/i

/** 判断 IPv4 四元组是否属于回环、内网、链路本地或保留地址（防 SSRF）。 */
function isPrivateIpv4Octets(a, b) {
  if (a === 127) return true // 127.0.0.0/8 回环
  if (a === 10) return true // 10.0.0.0/8 内网
  if (a === 0) return true // 0.0.0.0/8 未指定
  if (a === 169 && b === 254) return true // 169.254.0.0/16 链路本地 / 云元数据
  if (a === 192 && b === 168) return true // 192.168.0.0/16 内网
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 内网
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  return false
}

/** 解析点分十进制 IPv4，返回 4 字节数组或 null。 */
function parseIpv4(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return null
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return octets
}

/** 判断主机名是否命中回环、内网或云元数据地址（防 SSRF）。 */
function isBlockedPrivateHost(rawHostname) {
  const host = String(rawHostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
  if (!host) return true
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "localhost.localdomain"
  ) {
    return true
  }

  const ipv4 = parseIpv4(host)
  if (ipv4) return isPrivateIpv4Octets(ipv4[0], ipv4[1])

  // IPv6 回环 / 未指定 / 链路本地 / ULA / IPv4-mapped
  if (host.includes(":")) {
    if (host === "::1" || host === "::" || host === "0:0:0:0:0:0:0:1") {
      return true
    }
    // IPv4-mapped IPv6 点分形式（::ffff:127.0.0.1）
    const mappedDotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mappedDotted) {
      const mapped = parseIpv4(mappedDotted[1])
      if (mapped && isPrivateIpv4Octets(mapped[0], mapped[1])) return true
    }
    // Node URL 规范化后的 IPv4-mapped IPv6 十六进制形式（::ffff:7f00:1）
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16)
      const a = (hi >> 8) & 0xff
      const b = hi & 0xff
      if (isPrivateIpv4Octets(a, b)) return true
    }
    const firstHextet = host.split(":")[0]
    if (/^(fc|fd)[0-9a-f]{2}$/.test(firstHextet)) return true // fc00::/7 ULA
    if (/^fe[89ab][0-9a-f]$/.test(firstHextet)) return true // fe80::/10 链路本地
  }

  return false
}

/**
 * 校验图片抓取地址：仅允许公网 http(s) 或 data:image/*，
 * 拒绝 file:// 及回环/内网/云元数据地址。
 */
function validateImageFetchUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : ""
  if (!trimmed) throw new Error("Image URL is required")

  if (/^data:/i.test(trimmed)) {
    if (!DATA_IMAGE_RE.test(trimmed)) {
      throw new Error("Only data:image/* URLs are allowed")
    }
    return { kind: "data", url: trimmed }
  }

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid image URL: ${trimmed}`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked image URL protocol: ${parsed.protocol}`)
  }
  if (isBlockedPrivateHost(parsed.hostname)) {
    throw new Error(`Blocked private or loopback host: ${parsed.hostname}`)
  }
  return { kind: "http", url: parsed.toString() }
}

/** 解码 data:image/* URL 并校验字节上限。 */
function decodeDataImageUrl(dataUrl, maxBytes = DEFAULT_IMAGE_MAX_BYTES) {
  const match = String(dataUrl || "").match(DATA_IMAGE_RE)
  if (!match) {
    return { ok: false, error: "Invalid data:image/* URL" }
  }
  const contentType = match[1].toLowerCase()
  const params = match[2] || ""
  const isBase64 = /(?:^|;)base64(?:$|;)/i.test(params)
  const payload = match[3] || ""

  let buf
  try {
    if (isBase64) {
      const normalized = payload.replace(/\s+/g, "")
      buf = Buffer.from(normalized, "base64")
    } else {
      buf = Buffer.from(decodeURIComponent(payload), "utf8")
    }
  } catch (err) {
    return {
      ok: false,
      error: `Failed to decode data image: ${err?.message || err}`,
    }
  }

  if (buf.length > maxBytes) {
    return {
      ok: false,
      error: `Image exceeds max size (${buf.length} > ${maxBytes} bytes)`,
    }
  }
  return {
    ok: true,
    contentType,
    base64: buf.toString("base64"),
    byteLength: buf.length,
  }
}

/** 将图片原始字节写入系统临时目录（0o600 权限），供调用方读取后立即删除。 */
async function writeImageTempFile(rawBuf) {
  const filename = `berth-img-${crypto.randomBytes(12).toString("hex")}.bin`
  const tempPath = path.join(os.tmpdir(), filename)
  await fs.promises.writeFile(tempPath, rawBuf, { mode: 0o600 })
  return tempPath
}

/**
 * 流式读取响应体并严格限制最大字节数，避免无 Content-Length 时将超大响应无界读入内存。
 * 超过 limitBytes 立即取消 reader 并中止请求。
 */
async function readResponseBufferWithLimit(response, limitBytes, controller) {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader()
    const chunks = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        totalBytes += value.byteLength
        if (totalBytes > limitBytes) {
          try {
            await reader.cancel()
          } catch {}
          controller.abort()
          return {
            ok: false,
            error: `File exceeds max size (${totalBytes} > ${limitBytes} bytes)`,
          }
        }
        chunks.push(
          Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        )
      }
    } finally {
      try {
        reader.releaseLock?.()
      } catch {}
    }
    return { ok: true, buffer: Buffer.concat(chunks, totalBytes) }
  }

  // 兼容未暴露 ReadableStream 的自定义/Mock Response
  const rawBuf = Buffer.from(await response.arrayBuffer())
  if (rawBuf.length > limitBytes) {
    return {
      ok: false,
      error: `File exceeds max size (${rawBuf.length} > ${limitBytes} bytes)`,
    }
  }
  return { ok: true, buffer: rawBuf }
}

/**
 * 通过目标 Tab 的 Electron session.fetch 抓取图片字节（复用登录态与 Referer，防盗链 403，
 * 且不持久化任何 Cookie/凭证），同时执行 SSRF、体积与超时保护。
 * 当 preferTempFile 为 true，或 allowTempFile 为 true 且字节数超过 512 KiB 时，
 * 将原始字节写入 0600 临时文件并返回 tempPath，避免超大 base64 触发控制面帧上限。
 */
async function fetchImageWithSession({
  session,
  url,
  referer = "",
  maxBytes = DEFAULT_IMAGE_MAX_BYTES,
  timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS,
  allowTempFile = false,
  preferTempFile = false,
}) {
  const limitBytes =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.round(maxBytes)
      : DEFAULT_IMAGE_MAX_BYTES
  const limitMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.round(timeoutMs)
      : DEFAULT_IMAGE_TIMEOUT_MS

  let validated
  try {
    validated = validateImageFetchUrl(url)
  } catch (err) {
    return { ok: false, error: err?.message || String(err) }
  }

  if (validated.kind === "data") {
    const decoded = decodeDataImageUrl(validated.url, limitBytes)
    if (!decoded.ok) return decoded
    if (
      preferTempFile ||
      (allowTempFile && decoded.byteLength > TEMP_FILE_THRESHOLD_BYTES)
    ) {
      const rawBuf = Buffer.from(decoded.base64, "base64")
      const tempPath = await writeImageTempFile(rawBuf)
      return {
        ok: true,
        contentType: decoded.contentType,
        tempPath,
        byteLength: rawBuf.length,
        finalUrl: validated.url,
      }
    }
    return {
      ...decoded,
      finalUrl: validated.url,
    }
  }

  if (!session || typeof session.fetch !== "function") {
    return { ok: false, error: "Browser session.fetch is unavailable" }
  }

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, limitMs)
  try {
    const headers = {}
    if (typeof referer === "string" && /^https?:\/\//i.test(referer)) {
      headers.Referer = referer
    }
    const response = await session.fetch(validated.url, {
      headers,
      redirect: "follow",
      signal: controller.signal,
    })

    // 复核重定向后的最终地址，防止 302 跳转至内网/回环地址绕过 SSRF 检查
    if (response?.url) {
      validateImageFetchUrl(response.url)
    }

    if (!response || !response.ok) {
      return {
        ok: false,
        error:
          `HTTP ${response?.status ?? "unknown"} ${response?.statusText || ""}`.trim(),
      }
    }

    const contentLengthHeader = response.headers?.get?.("content-length")
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader)
      if (Number.isFinite(declared) && declared > limitBytes) {
        try {
          await response.body?.cancel?.()
        } catch {}
        controller.abort()
        return {
          ok: false,
          error: `Image exceeds max size (${declared} > ${limitBytes} bytes)`,
        }
      }
    }

    const bodyResult = await readResponseBufferWithLimit(
      response,
      limitBytes,
      controller
    )
    if (!bodyResult.ok) {
      return bodyResult
    }
    const rawBuf = bodyResult.buffer

    const rawContentType =
      response.headers?.get?.("content-type") || "application/octet-stream"
    const contentType =
      rawContentType.split(";")[0].trim().toLowerCase() ||
      "application/octet-stream"
    const finalUrl = response.url || validated.url

    if (
      preferTempFile ||
      (allowTempFile && rawBuf.length > TEMP_FILE_THRESHOLD_BYTES)
    ) {
      const tempPath = await writeImageTempFile(rawBuf)
      return {
        ok: true,
        contentType,
        tempPath,
        byteLength: rawBuf.length,
        finalUrl,
      }
    }

    return {
      ok: true,
      contentType,
      base64: rawBuf.toString("base64"),
      byteLength: rawBuf.length,
      finalUrl,
    }
  } catch (err) {
    const message =
      timedOut || err?.name === "AbortError"
        ? `Image fetch timed out after ${limitMs}ms`
        : err?.message || String(err)
    return { ok: false, error: message }
  } finally {
    clearTimeout(timer)
  }
}

module.exports = {
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_IMAGE_TIMEOUT_MS,
  TEMP_FILE_THRESHOLD_BYTES,
  isBlockedPrivateHost,
  validateImageFetchUrl,
  decodeDataImageUrl,
  fetchImageWithSession,
  buildExtractArticleScript,
  readResponseBufferWithLimit,
}
