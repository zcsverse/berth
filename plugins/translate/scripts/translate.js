// 划词翻译脚本：支持免费引擎并发竞速（腾讯交互翻译、火山翻译、Google）以及 DeepL / OpenAI 兼容接口。

import {
  findByText,
  looksMostlyChinese,
  resolveLearningPair,
} from "./notebook-store.js"

const MAX_TEXT_CHARS = 5000
const ENGINE_TIMEOUT_MS = 8000
const RACE_PROVIDERS = ["tencenttransmart", "huoshanweb", "googleapi"]
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

const PROVIDER_LABELS = {
  auto: { en: "Auto (free race)", "zh-CN": "自动（免费竞速）" },
  tencenttransmart: { en: "Tencent Transmart", "zh-CN": "腾讯交互翻译" },
  huoshanweb: { en: "Volcengine", "zh-CN": "火山翻译" },
  googleapi: { en: "Google (googleapis)", "zh-CN": "Google（googleapis）" },
  google: { en: "Google Translate", "zh-CN": "Google Translate" },
  deepl: { en: "DeepL", "zh-CN": "DeepL" },
  openaiCompatible: { en: "OpenAI-compatible", "zh-CN": "OpenAI 兼容" },
}

function providerLabel(id, locale) {
  const entry = PROVIDER_LABELS[id]
  if (!entry) return id
  return entry[locale] || entry.en
}

function langBase(code) {
  return String(code || "").split("-")[0] || ""
}

function normalizeLang(raw, allowAuto) {
  const s = String(raw || "").trim()
  if (!s) return allowAuto ? "auto" : ""
  const lower = s.toLowerCase()
  if (allowAuto && (lower === "auto" || lower === "detect")) return "auto"
  if (
    lower === "zh" ||
    lower === "zh-cn" ||
    lower === "zh-hans" ||
    lower === "chinese"
  ) {
    return "zh-CN"
  }
  if (lower === "en" || lower === "english") return "en"
  if (lower === "ja" || lower === "jp" || lower === "japanese") return "ja"
  if (lower === "ko" || lower === "korean") return "ko"
  if (lower === "fr" || lower === "french") return "fr"
  if (lower === "de" || lower === "german") return "de"
  if (lower === "es" || lower === "spanish") return "es"
  return s
}

function resolveTargetLang(text, requested) {
  const trimmed = String(requested || "").trim()
  if (trimmed && trimmed !== "auto") {
    return normalizeLang(trimmed, false)
  }
  return looksMostlyChinese(text) ? "en" : "zh-CN"
}

function normalizeProviderId(raw) {
  const trimmed = String(raw || "").trim()
  if (!trimmed) return "auto"
  if (trimmed.toLowerCase() === "openaicompatible") return "openaiCompatible"
  return trimmed
}

function encodeForm(pairs) {
  return pairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&")
}

function optionalEndpoint(baseUrl, defaultRoot, suffix) {
  const base = (String(baseUrl || "").trim() || defaultRoot).replace(/\/+$/, "")
  return base.endsWith(suffix) ? base : `${base}${suffix}`
}

function httpError(label, status, body) {
  const snippet = String(body || "").slice(0, 180)
  return new Error(`${label} failed (HTTP ${status}): ${snippet}`)
}

function buildGoogleRequest(host, text, source, target) {
  const sl = source === "auto" ? "auto" : source
  const query = encodeForm([
    ["client", "gtx"],
    ["sl", sl],
    ["tl", target],
    ["dt", "t"],
    ["q", text],
  ])
  return {
    url: `${host.replace(/\/+$/, "")}/translate_a/single?${query}`,
    method: "GET",
    headers: { "User-Agent": UA },
    timeoutMs: ENGINE_TIMEOUT_MS,
  }
}

function parseGoogleBody(body) {
  const data = JSON.parse(body)
  const segments =
    Array.isArray(data) && Array.isArray(data[0]) ? data[0] : null
  if (!segments) throw new Error("Unexpected Google translation response")
  let out = ""
  for (const seg of segments) {
    if (Array.isArray(seg) && typeof seg[0] === "string") {
      out += seg[0]
    }
  }
  if (!out.trim()) throw new Error("Empty Google translation result")
  return out.trim()
}

function buildHuoshanRequest(text, source, target) {
  const from = source === "auto" ? "auto" : langBase(source)
  const to = langBase(target)
  return {
    url: "https://translate.volcengine.com/crx/translate/v1",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": UA,
    },
    body: JSON.stringify({
      source_language: from,
      target_language: to,
      text,
    }),
    timeoutMs: ENGINE_TIMEOUT_MS,
  }
}

function parseHuoshanBody(body) {
  const data = JSON.parse(body)
  if (typeof data?.translation === "string" && data.translation.trim()) {
    return data.translation.trim()
  }
  throw new Error("Unexpected Volcengine translation response")
}

function buildTencentRequest(text, source, target) {
  const from = source === "auto" ? "auto" : langBase(source)
  const to = langBase(target)
  return {
    url: "https://transmart.qq.com/api/imt",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": UA,
      Referer: "https://transmart.qq.com/zh-CN/index",
    },
    body: JSON.stringify({
      header: {
        fn: "auto_translation",
        client_key:
          "browser-chrome-110.0.0-Mac OS-df4bd4c5-a65d-44b2-a40f-42f34f3535f2-1677486696487",
      },
      type: "plain",
      model_category: "normal",
      source: {
        lang: from,
        text_list: [text],
      },
      target: {
        lang: to,
      },
    }),
    timeoutMs: ENGINE_TIMEOUT_MS,
  }
}

function parseTencentBody(body) {
  const data = JSON.parse(body)
  if (Array.isArray(data?.auto_translation)) {
    const parts = data.auto_translation.filter((x) => typeof x === "string")
    const out = parts.join("\n").trim()
    if (out) return out
  }
  throw new Error("Unexpected Tencent Transmart translation response")
}

function deeplSource(code) {
  if (code === "zh-CN" || code === "zh-Hans") return "ZH"
  if (code === "en") return "EN"
  return langBase(code).toUpperCase()
}

function deeplTarget(code) {
  if (code === "zh-CN" || code === "zh-Hans") return "ZH-HANS"
  if (code === "en") return "EN-US"
  return langBase(code).toUpperCase()
}

async function translateDeepl(text, source, target, settings) {
  const apiKey = String(settings.deeplApiKey || "").trim()
  if (!apiKey) {
    throw new Error("DeepL requires API key (Settings → Plugins → Translate)")
  }
  const url = optionalEndpoint(
    settings.deeplBaseUrl,
    "https://api-free.deepl.com",
    "/v2/translate"
  )
  const form = [
    ["text", text],
    ["target_lang", deeplTarget(target)],
  ]
  if (source !== "auto") {
    form.push(["source_lang", deeplSource(source)])
  }
  const resp = await berth.http.fetch(url, {
    method: "POST",
    headers: {
      Authorization: `DeepL-Auth-Key ${apiKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: encodeForm(form),
    timeoutMs: ENGINE_TIMEOUT_MS,
  })
  if (resp.status < 200 || resp.status >= 300) {
    throw httpError("DeepL", resp.status, resp.text)
  }
  const data = JSON.parse(resp.text)
  const translated = data?.translations?.[0]?.text
  if (typeof translated === "string" && translated.trim()) {
    return translated.trim()
  }
  throw new Error("Unexpected DeepL translation response")
}

async function translateOpenAiCompatible(text, source, target, settings) {
  const apiKey = String(settings.openaiApiKey || "").trim()
  if (!apiKey) {
    throw new Error(
      "OpenAI-compatible requires API key (Settings → Plugins → Translate)"
    )
  }
  const model = String(settings.openaiModel || "").trim()
  if (!model) {
    throw new Error(
      "OpenAI-compatible requires model (Settings → Plugins → Translate)"
    )
  }
  const url = optionalEndpoint(
    settings.openaiBaseUrl,
    "https://api.openai.com/v1",
    "/chat/completions"
  )
  const from = source === "auto" ? "the source language" : source
  const prompt =
    `Translate the text below from ${from} to ${target}.\n\n` +
    `Rules:\n` +
    `- Translate the meaning, not word order.\n` +
    `- Keep code, identifiers, paths, URLs and commands unchanged.\n` +
    `- Output only the translation.\n\n` +
    `Text:\n${text}`

  const resp = await berth.http.fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content:
            "You are a professional translator. Output only the translation.",
        },
        { role: "user", content: prompt },
      ],
    }),
    timeoutMs: ENGINE_TIMEOUT_MS,
  })
  if (resp.status < 200 || resp.status >= 300) {
    throw httpError("OpenAI-compatible", resp.status, resp.text)
  }
  const data = JSON.parse(resp.text)
  const content = data?.choices?.[0]?.message?.content
  if (typeof content === "string" && content.trim()) {
    return content.trim()
  }
  throw new Error("Unexpected OpenAI-compatible response")
}

function freeEngineSpec(provider, text, source, target) {
  switch (provider) {
    case "tencenttransmart":
      return {
        label: "Tencent Transmart",
        request: buildTencentRequest(text, source, target),
        parse: parseTencentBody,
      }
    case "huoshanweb":
      return {
        label: "Volcengine Web",
        request: buildHuoshanRequest(text, source, target),
        parse: parseHuoshanBody,
      }
    case "googleapi":
      return {
        label: "Google Translate",
        request: buildGoogleRequest(
          "https://translate.googleapis.com",
          text,
          source,
          target
        ),
        parse: parseGoogleBody,
      }
    case "google":
      return {
        label: "Google Translate",
        request: buildGoogleRequest(
          "https://translate.google.com",
          text,
          source,
          target
        ),
        parse: parseGoogleBody,
      }
    default:
      return null
  }
}

async function runSingleFreeEngine(provider, text, source, target) {
  const spec = freeEngineSpec(provider, text, source, target)
  if (!spec) throw new Error(`Unknown translation provider: ${provider}`)
  const { url, ...options } = spec.request
  const resp = await berth.http.fetch(url, options)
  if (resp.status < 200 || resp.status >= 300) {
    throw httpError(spec.label, resp.status, resp.text)
  }
  return spec.parse(resp.text)
}

async function raceFreeEngines(text, source, target) {
  const specs = RACE_PROVIDERS.map((id) => ({
    id,
    ...freeEngineSpec(id, text, source, target),
  }))
  const first = await berth.http.fetchFirst(specs.map((s) => s.request))
  const winner = specs[first.index]
  try {
    return { text: winner.parse(first.text), provider: winner.id }
  } catch (parseErr) {
    // 首个 2xx 响应体异常时（如被风控返回校验页），按顺序回退其余免费引擎。
    let lastErr = parseErr
    for (const spec of specs) {
      if (spec.id === winner.id) continue
      try {
        const out = await runSingleFreeEngine(spec.id, text, source, target)
        return { text: out, provider: spec.id }
      } catch (err) {
        lastErr = err
      }
    }
    throw lastErr
  }
}

async function buildFooterActions(
  originalText,
  translatedText,
  locale,
  targetLang,
  stored
) {
  const pair = resolveLearningPair(
    originalText,
    translatedText,
    targetLang !== "zh-CN" ? targetLang : undefined
  )
  let alreadySaved = false
  try {
    alreadySaved = Boolean(await findByText(pair.text))
  } catch {
    alreadySaved = false
  }
  const isZh = String(locale || "")
    .toLowerCase()
    .startsWith("zh")
  return [
    {
      id: "speak",
      title: isZh ? "朗读" : "Speak",
      icon: "volume",
      script: "scripts/tts.js",
      repeatable: true,
      autoRun: Boolean(stored?.ttsAutoPlay),
      input: {
        text: pair.text,
        lang: pair.lang,
      },
    },
    {
      id: "save",
      title: isZh ? "收藏" : "Save",
      doneTitle: isZh ? "已收藏" : "Saved",
      icon: "bookmark",
      script: "scripts/notebook.js",
      done: alreadySaved,
      input: {
        action: "save",
        text: pair.text,
        translation: pair.translation,
        lang: pair.lang,
        preserveOrder: true,
      },
    },
  ]
}

export default async function translate(input) {
  const text = String(input?.text || "").trim()
  if (!text) throw new Error("Empty text")
  if (Array.from(text).length > MAX_TEXT_CHARS) {
    throw new Error(
      `Text too long for translation (max ${MAX_TEXT_CHARS} characters)`
    )
  }

  const locale = String(input?.locale || "en")
  const stored = (await berth.storage.get("settings")) || {}
  const source = normalizeLang(input?.sourceLang || "auto", true)
  const target = resolveTargetLang(text, input?.targetLang || stored.targetLang)
  if (!target) throw new Error("Missing target language")

  const provider = normalizeProviderId(input?.provider || stored.provider)
  const includeActions = input?.includeActions !== false

  if (provider === "auto") {
    const raced = await raceFreeEngines(text, source, target)
    const actions = includeActions
      ? await buildFooterActions(text, raced.text, locale, target, stored)
      : undefined
    return {
      text: raced.text,
      meta: providerLabel(raced.provider, locale),
      provider: raced.provider,
      targetLang: target,
      ...(actions ? { actions } : {}),
    }
  }

  let translated
  if (provider === "deepl") {
    translated = await translateDeepl(text, source, target, stored)
  } else if (provider === "openaiCompatible") {
    translated = await translateOpenAiCompatible(text, source, target, stored)
  } else {
    translated = await runSingleFreeEngine(provider, text, source, target)
  }

  const actions = includeActions
    ? await buildFooterActions(text, translated, locale, target, stored)
    : undefined

  return {
    text: translated,
    meta: providerLabel(provider, locale),
    provider,
    targetLang: target,
    ...(actions ? { actions } : {}),
  }
}
