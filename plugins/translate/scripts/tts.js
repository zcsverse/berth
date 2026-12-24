// 语音朗读（TTS）脚本：支持免费在线语音（有道发音 / Google TTS）、OpenAI 兼容 TTS 与系统朗读回退。

import { detectStudyLang, looksMostlyChinese } from "./notebook-store.js"

const TTS_TIMEOUT_MS = 10000
const MAX_TTS_CHARS = 1000
const MAX_GOOGLE_CHARS = 200
const MAX_YOUDAO_CHARS = 300
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

const YOUDAO_LANG_PARAM = {
  ja: "jap",
  ko: "ko",
  fr: "fr",
  "zh-CN": "zh",
}

const BCP47_BY_LANG = {
  "zh-CN": "zh-CN",
  en: "en-US",
  ja: "ja-JP",
  ko: "ko-KR",
  fr: "fr-FR",
  de: "de-DE",
  es: "es-ES",
}

function clampRate(raw) {
  const n = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(n)) return 1
  return Math.min(1.5, Math.max(0.75, n))
}

function normalizeAccent(raw) {
  const s = String(raw || "").trim()
  if (s === "en-GB" || s.toLowerCase() === "uk") return "en-GB"
  return "en-US"
}

export function resolveSpeechLang(text, langHint, accent = "en-US") {
  const hint = String(langHint || "").trim()
  const lower = hint.toLowerCase()
  let code = ""
  let explicitAccent = ""
  if (hint && lower !== "auto" && lower !== "other") {
    if (lower === "en-gb" || lower === "uk") {
      code = "en"
      explicitAccent = "en-GB"
    } else if (lower === "en-us" || lower === "us") {
      code = "en"
      explicitAccent = "en-US"
    } else if (lower.startsWith("zh")) code = "zh-CN"
    else if (lower.startsWith("en")) code = "en"
    else if (lower.startsWith("ja") || lower === "jp") code = "ja"
    else if (lower.startsWith("ko")) code = "ko"
    else if (lower.startsWith("fr")) code = "fr"
    else if (lower.startsWith("de")) code = "de"
    else if (lower.startsWith("es")) code = "es"
    else code = hint
  } else if (looksMostlyChinese(text)) {
    code = "zh-CN"
  } else {
    const detected = detectStudyLang(text)
    code = detected === "other" ? "en" : detected
  }

  const normalizedAccent = normalizeAccent(explicitAccent || accent)
  const bcp47 =
    code === "en" ? normalizedAccent : BCP47_BY_LANG[code] || code || "en-US"
  return { code, bcp47, accent: normalizedAccent }
}

function trimToSpeechLimit(text, maxChars) {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  const sliced = chars.slice(0, maxChars).join("")
  const boundary = sliced.search(
    /[\s,.!?;:，。！？；：][^ \s,.!?;:，。！？；：]*$/
  )
  return boundary > maxChars * 0.5
    ? sliced.slice(0, boundary).trim()
    : sliced.trim()
}

function optionalEndpoint(baseUrl, defaultRoot, suffix) {
  const base = (String(baseUrl || "").trim() || defaultRoot).replace(/\/+$/, "")
  return base.endsWith(suffix) ? base : `${base}${suffix}`
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return ""
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(v || "")
  }
  return ""
}

function assertAudioResponse(label, resp) {
  if (resp.status < 200 || resp.status >= 300) {
    const snippet = String(resp.text || "").slice(0, 160)
    throw new Error(`${label} failed (HTTP ${resp.status}): ${snippet}`)
  }
  const base64 = String(resp.base64 || "").trim()
  if (!base64) {
    throw new Error(`${label} returned empty audio`)
  }
  const contentType = headerValue(resp.headers, "content-type")
    .split(";")[0]
    .trim()
    .toLowerCase()
  if (contentType && contentType.startsWith("text/")) {
    throw new Error(`${label} returned non-audio content (${contentType})`)
  }
  return {
    base64,
    mimeType:
      contentType && contentType.startsWith("audio/")
        ? contentType
        : "audio/mpeg",
  }
}

export function buildYoudaoTtsUrl(text, code, accent = "en-US") {
  const trimmed = trimToSpeechLimit(text, MAX_YOUDAO_CHARS)
  const encoded = encodeURIComponent(trimmed)
  if (code === "en") {
    // 有道接口：type=1 英音，type=2 美音
    const type = normalizeAccent(accent) === "en-GB" ? "1" : "2"
    return `https://dict.youdao.com/dictvoice?audio=${encoded}&type=${type}`
  }
  const le = YOUDAO_LANG_PARAM[code]
  if (!le) return null
  return `https://dict.youdao.com/dictvoice?audio=${encoded}&le=${le}`
}

export function buildGoogleTtsUrl(text, code, accent = "en-US") {
  const trimmed = trimToSpeechLimit(text, MAX_GOOGLE_CHARS)
  const tl =
    code === "en" ? normalizeAccent(accent) : code === "zh-CN" ? "zh-CN" : code
  return (
    "https://translate.googleapis.com/translate_tts" +
    `?ie=UTF-8&client=gtx&tl=${encodeURIComponent(tl)}&q=${encodeURIComponent(trimmed)}`
  )
}

async function fetchYoudaoAudio(text, code, accent) {
  const url = buildYoudaoTtsUrl(text, code, accent)
  if (!url) {
    throw new Error(`Youdao voice does not support language: ${code}`)
  }
  const resp = await berth.http.fetch(url, {
    method: "GET",
    headers: { "User-Agent": UA },
    responseType: "base64",
    timeoutMs: TTS_TIMEOUT_MS,
  })
  return assertAudioResponse("Youdao TTS", resp)
}

async function fetchGoogleAudio(text, code, accent) {
  const url = buildGoogleTtsUrl(text, code, accent)
  const resp = await berth.http.fetch(url, {
    method: "GET",
    headers: {
      "User-Agent": UA,
      Referer: "https://translate.google.com/",
    },
    responseType: "base64",
    timeoutMs: TTS_TIMEOUT_MS,
  })
  return assertAudioResponse("Google TTS", resp)
}

async function fetchOpenAiAudio(text, rate, settings) {
  const apiKey = String(settings.openaiApiKey || "").trim()
  if (!apiKey) {
    throw new Error(
      "OpenAI-compatible TTS requires API key (Settings → Plugins → Translate)"
    )
  }
  const model = String(settings.ttsOpenaiModel || "tts-1").trim() || "tts-1"
  const voice = String(settings.ttsOpenaiVoice || "nova").trim() || "nova"
  const url = optionalEndpoint(
    settings.openaiBaseUrl,
    "https://api.openai.com/v1",
    "/audio/speech"
  )
  const resp = await berth.http.fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      voice,
      input: text,
      speed: rate,
      response_format: "mp3",
    }),
    responseType: "base64",
    timeoutMs: TTS_TIMEOUT_MS,
  })
  return assertAudioResponse("OpenAI TTS", resp)
}

export default async function speak(input) {
  const rawText = String(input?.text || "").trim()
  if (!rawText) throw new Error("Empty text")
  const text = trimToSpeechLimit(rawText, MAX_TTS_CHARS)

  const stored = (await berth.storage.get("settings")) || {}
  const provider = String(
    input?.provider || stored.ttsProvider || "auto"
  ).trim()
  const configuredLang = String(stored.ttsLang || "auto").trim()
  const effectiveLangHint =
    configuredLang && configuredLang !== "auto"
      ? configuredLang
      : input?.lang || "auto"
  const rawAccent = input?.accent || stored.ttsAccent || "en-US"
  const rate = clampRate(input?.rate ?? stored.ttsRate ?? 1.0)
  const browserVoice = String(
    input?.voice ?? stored.ttsBrowserVoice ?? ""
  ).trim()
  const { code, bcp47, accent } = resolveSpeechLang(
    text,
    effectiveLangHint,
    rawAccent
  )

  if (provider === "browser") {
    return {
      mode: "browser",
      provider: "browser",
      lang: bcp47,
      rate,
      speak: {
        text,
        lang: bcp47,
        rate,
        ...(browserVoice ? { voice: browserVoice } : {}),
      },
    }
  }

  if (provider === "openai") {
    const audio = await fetchOpenAiAudio(text, rate, stored)
    // OpenAI TTS 已按 speed 生成语速，前端播放速率保持 1.0 避免二次加速
    return {
      mode: "audio",
      provider: "openai",
      lang: bcp47,
      rate: 1,
      audio,
    }
  }

  if (provider === "youdao") {
    const audio = await fetchYoudaoAudio(text, code, accent)
    return {
      mode: "audio",
      provider: "youdao",
      lang: bcp47,
      rate,
      audio,
    }
  }

  if (provider === "google") {
    const audio = await fetchGoogleAudio(text, code, accent)
    return {
      mode: "audio",
      provider: "google",
      lang: bcp47,
      rate,
      audio,
    }
  }

  // auto：优先免费在线自然语音（有道支持该语种时优先有道，失败切 Google），全部失败时回退系统朗读
  const chain = buildYoudaoTtsUrl(text, code, accent)
    ? [
        ["youdao", () => fetchYoudaoAudio(text, code, accent)],
        ["google", () => fetchGoogleAudio(text, code, accent)],
      ]
    : [["google", () => fetchGoogleAudio(text, code, accent)]]

  for (const [id, run] of chain) {
    try {
      const audio = await run()
      return {
        mode: "audio",
        provider: id,
        lang: bcp47,
        rate,
        audio,
      }
    } catch {
      // 继续尝试下一个候选源
    }
  }

  return {
    mode: "browser",
    provider: "browser",
    fallback: true,
    lang: bcp47,
    rate,
    speak: {
      text,
      lang: bcp47,
      rate,
      ...(browserVoice ? { voice: browserVoice } : {}),
    },
  }
}
