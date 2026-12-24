// 多语言语法纠错脚本：支持英语、日语、韩语、法语、德语、西班牙语等。
// 配置了 OpenAI 兼容模型时优先使用 AI 深度纠错与讲解，未配置时回退到免费 LanguageTool 公共接口。

import { detectStudyLang, normalizeStudyLang } from "./notebook-store.js"

const MAX_TEXT_CHARS = 3000
const LANGUAGETOOL_TIMEOUT_MS = 12000
const OPENAI_TIMEOUT_MS = 25000

const LANG_NAMES = {
  en: "English",
  ja: "Japanese",
  ko: "Korean",
  fr: "French",
  de: "German",
  es: "Spanish",
}

const LANGUAGETOOL_CODES = {
  en: "en-US",
  ja: "ja-JP",
  fr: "fr",
  de: "de-DE",
  es: "es",
}

function optionalEndpoint(baseUrl, defaultRoot, suffix) {
  const base = (String(baseUrl || "").trim() || defaultRoot).replace(/\/+$/, "")
  return base.endsWith(suffix) ? base : `${base}${suffix}`
}

function encodeForm(pairs) {
  return pairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&")
}

function httpError(label, status, body) {
  const snippet = String(body || "").slice(0, 180)
  return new Error(`${label} failed (HTTP ${status}): ${snippet}`)
}

function isZhLocale(locale) {
  return String(locale || "")
    .toLowerCase()
    .startsWith("zh")
}

export function resolveGrammarLang(text, requestedLang) {
  const explicit = normalizeStudyLang(requestedLang)
  if (explicit && explicit !== "other") return explicit
  const detected = detectStudyLang(text)
  return detected === "other" ? "en" : detected
}

/**
 * 将 LanguageTool 返回的 matches 转为修正后的文本与结构化问题列表。
 */
export function applyLanguageToolMatches(text, matches) {
  const safeMatches = Array.isArray(matches) ? matches : []
  const valid = safeMatches
    .filter(
      (m) =>
        m &&
        typeof m.offset === "number" &&
        typeof m.length === "number" &&
        m.offset >= 0 &&
        m.length >= 0 &&
        m.offset + m.length <= text.length
    )
    .sort((a, b) => a.offset - b.offset)

  const nonOverlapping = []
  let lastEnd = -1
  for (const m of valid) {
    if (m.offset < lastEnd) continue
    nonOverlapping.push(m)
    lastEnd = m.offset + m.length
  }

  let corrected = text
  for (let i = nonOverlapping.length - 1; i >= 0; i -= 1) {
    const m = nonOverlapping[i]
    const replacement = m.replacements?.[0]?.value
    if (typeof replacement === "string") {
      corrected =
        corrected.slice(0, m.offset) +
        replacement +
        corrected.slice(m.offset + m.length)
    }
  }

  const issues = nonOverlapping.map((m) => {
    const original = text.slice(m.offset, m.offset + m.length)
    const suggestion =
      typeof m.replacements?.[0]?.value === "string"
        ? m.replacements[0].value
        : ""
    const category = String(
      m.rule?.category?.name || m.rule?.issueType || "Grammar"
    ).trim()
    const explanation = String(m.message || m.shortMessage || "").trim()
    return {
      original,
      suggestion,
      category,
      explanation,
    }
  })

  return { corrected, issues }
}

/**
 * 容错解析 OpenAI 兼容模型返回的 JSON（支持去除 ```json 代码块围栏）。
 */
export function parseOpenAiGrammarPayload(rawContent, fallbackOriginal) {
  let cleaned = String(rawContent || "").trim()
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) {
    cleaned = fenced[1].trim()
  }
  const start = cleaned.indexOf("{")
  const end = cleaned.lastIndexOf("}")
  if (start >= 0 && end > start) {
    cleaned = cleaned.slice(start, end + 1)
  }
  const data = JSON.parse(cleaned)
  const corrected =
    typeof data?.corrected === "string" && data.corrected.trim()
      ? data.corrected.trim()
      : fallbackOriginal
  const summary = typeof data?.summary === "string" ? data.summary.trim() : ""
  const issues = Array.isArray(data?.issues)
    ? data.issues
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
          original: String(item.original || "").trim(),
          suggestion: String(item.suggestion || "").trim(),
          category: String(item.category || "Grammar").trim(),
          explanation: String(item.explanation || "").trim(),
        }))
        .filter((item) => item.original || item.suggestion || item.explanation)
    : []
  return { corrected, summary, issues }
}

async function checkWithLanguageTool(text, lang, locale) {
  const ltLang = LANGUAGETOOL_CODES[lang] || "auto"
  const resp = await berth.http.fetch("https://api.languagetool.org/v2/check", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: encodeForm([
      ["text", text],
      ["language", ltLang],
    ]),
    timeoutMs: LANGUAGETOOL_TIMEOUT_MS,
  })
  if (resp.status < 200 || resp.status >= 300) {
    throw httpError("LanguageTool", resp.status, resp.text)
  }
  const data = JSON.parse(resp.text)
  const { corrected, issues } = applyLanguageToolMatches(text, data?.matches)
  const hasIssues = issues.length > 0
  const summary = hasIssues
    ? isZhLocale(locale)
      ? `发现 ${issues.length} 处语法或拼写问题`
      : `Found ${issues.length} grammar or spelling issue(s)`
    : isZhLocale(locale)
      ? "未发现明显语法或拼写错误"
      : "No obvious grammar or spelling issues found"

  return {
    engine: "languagetool",
    engineLabel: "LanguageTool",
    lang,
    original: text,
    corrected,
    hasIssues,
    summary,
    issues,
  }
}

async function checkWithOpenAi(text, lang, locale, settings) {
  const apiKey = String(settings.openaiApiKey || "").trim()
  const model = String(settings.openaiModel || "").trim()
  const url = optionalEndpoint(
    settings.openaiBaseUrl,
    "https://api.openai.com/v1",
    "/chat/completions"
  )
  const targetLangName = LANG_NAMES[lang] || "the target language"
  const explainLang = isZhLocale(locale) ? "Simplified Chinese" : "English"
  const systemPrompt =
    `You are an expert ${targetLangName} language coach. Analyze the user's ${targetLangName} text for grammar, particles/conjugation/tense, spelling, word choice, politeness/register, and natural phrasing. ` +
    "Return ONLY valid JSON with no extra prose, using this exact schema: " +
    `{"corrected":"full corrected ${targetLangName} text","summary":"brief overall feedback in ${explainLang}","issues":[{"original":"wrong or awkward span","suggestion":"corrected span","category":"Grammar|Spelling|Word Choice|Style|Punctuation","explanation":"concise reason in ${explainLang}"}]}. ` +
    "If the text is already natural and error-free, set corrected equal to the original text and issues to []."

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
        { role: "system", content: systemPrompt },
        { role: "user", content: text },
      ],
    }),
    timeoutMs: OPENAI_TIMEOUT_MS,
  })
  if (resp.status < 200 || resp.status >= 300) {
    throw httpError("OpenAI-compatible", resp.status, resp.text)
  }
  const data = JSON.parse(resp.text)
  const content = data?.choices?.[0]?.message?.content
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("Unexpected OpenAI-compatible response")
  }
  const parsed = parseOpenAiGrammarPayload(content, text)
  const hasIssues =
    parsed.issues.length > 0 || parsed.corrected.trim() !== text.trim()

  return {
    engine: "openaiCompatible",
    engineLabel: `AI (${model})`,
    lang,
    original: text,
    corrected: parsed.corrected,
    hasIssues,
    summary:
      parsed.summary ||
      (hasIssues
        ? isZhLocale(locale)
          ? `发现 ${parsed.issues.length || 1} 处可改进之处`
          : `Found ${parsed.issues.length || 1} suggested improvement(s)`
        : isZhLocale(locale)
          ? "语法正确，表达自然"
          : "Grammar looks good and natural"),
    issues: parsed.issues,
  }
}

export default async function grammar(input) {
  const text = String(input?.text || "").trim()
  if (!text) throw new Error("Empty text")
  if (Array.from(text).length > MAX_TEXT_CHARS) {
    throw new Error(
      `Text too long for grammar check (max ${MAX_TEXT_CHARS} characters)`
    )
  }

  const locale = String(input?.locale || "zh-CN")
  const lang = resolveGrammarLang(text, input?.lang)
  const requestedEngine = String(input?.engine || "auto")
  const stored = (await berth.storage.get("settings")) || {}
  const hasOpenAi =
    Boolean(String(stored.openaiApiKey || "").trim()) &&
    Boolean(String(stored.openaiModel || "").trim())

  if (requestedEngine === "languagetool") {
    return await checkWithLanguageTool(text, lang, locale)
  }
  if (requestedEngine === "openaiCompatible" || hasOpenAi) {
    if (!hasOpenAi) {
      throw new Error(
        "OpenAI-compatible requires API key and model (Settings → Plugins → Translate)"
      )
    }
    return await checkWithOpenAi(text, lang, locale, stored)
  }

  return await checkWithLanguageTool(text, lang, locale)
}
