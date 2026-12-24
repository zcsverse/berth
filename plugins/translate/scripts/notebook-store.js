// 多语言学习收藏本存储模块：负责语言识别、单词/句子归类、去重与读写。

export const NOTEBOOK_KEY = "notebook"
const MAX_NOTEBOOK_ITEMS = 2000

const SUPPORTED_LANGS = new Set(["en", "ja", "ko", "fr", "de", "es", "other"])

export function hasJapaneseKana(text) {
  for (const ch of String(text || "")) {
    const cp = ch.codePointAt(0)
    // 平假名 3040-309F、片假名 30A0-30FF、半角片假名 FF65-FF9F
    if ((cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xff65 && cp <= 0xff9f)) {
      return true
    }
  }
  return false
}

export function hasKoreanHangul(text) {
  for (const ch of String(text || "")) {
    const cp = ch.codePointAt(0)
    if (
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0x1100 && cp <= 0x11ff) ||
      (cp >= 0x3130 && cp <= 0x318f)
    ) {
      return true
    }
  }
  return false
}

/**
 * 判断文本是否以中文为主（排除含日文假名或韩文谚文的文本）。
 */
export function looksMostlyChinese(text) {
  const str = String(text || "")
  if (hasJapaneseKana(str) || hasKoreanHangul(str)) return false
  let cjk = 0
  let letters = 0
  for (const ch of str) {
    const cp = ch.codePointAt(0)
    if (cp >= 0x4e00 && cp <= 0x9fff) {
      cjk += 1
    } else if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)) {
      letters += 1
    }
  }
  return cjk > 0 && cjk >= letters
}

/**
 * 兼容旧引用别名。
 */
export const looksMostlyCjk = looksMostlyChinese

export function normalizeStudyLang(raw) {
  const lower = String(raw || "")
    .trim()
    .toLowerCase()
  if (!lower || lower === "auto") return ""
  if (lower === "en" || lower.startsWith("en-") || lower === "english") {
    return "en"
  }
  if (
    lower === "ja" ||
    lower === "jp" ||
    lower.startsWith("ja-") ||
    lower === "japanese"
  ) {
    return "ja"
  }
  if (lower === "ko" || lower.startsWith("ko-") || lower === "korean") {
    return "ko"
  }
  if (lower === "fr" || lower.startsWith("fr-") || lower === "french") {
    return "fr"
  }
  if (lower === "de" || lower.startsWith("de-") || lower === "german") {
    return "de"
  }
  if (lower === "es" || lower.startsWith("es-") || lower === "spanish") {
    return "es"
  }
  if (lower === "other") return "other"
  return ""
}

/**
 * 根据字符特征自动推断学习语言（无法细分拉丁语系时默认 en）。
 */
export function detectStudyLang(text, hint) {
  const hinted = normalizeStudyLang(hint)
  if (hinted) return hinted
  const str = String(text || "")
  if (hasJapaneseKana(str)) return "ja"
  if (hasKoreanHangul(str)) return "ko"
  if (/[àâçéèêëîïôùûüÿœæ]/i.test(str)) return "fr"
  if (/[äöüß]/i.test(str)) return "de"
  if (/[ñáíóú¿¡]/i.test(str)) return "es"
  if (/[a-zA-Z]/.test(str)) return "en"
  return "other"
}

export function normalizeEntryKey(text) {
  return String(text || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
}

export function inferEntryKind(text, lang) {
  const cleaned = String(text || "").trim()
  if (!cleaned) return "word"
  if (/[\r\n]/.test(cleaned)) return "sentence"
  if (/[.!?。！？;；]/.test(cleaned)) return "sentence"
  const resolvedLang = lang || detectStudyLang(cleaned)
  // 日语/其他无空格分词语言按字符长度区分单词与句子
  if (resolvedLang === "ja" || hasJapaneseKana(cleaned)) {
    return Array.from(cleaned).length <= 8 ? "word" : "sentence"
  }
  const words = cleaned.split(/\s+/).filter(Boolean)
  return words.length <= 4 ? "word" : "sentence"
}

/**
 * 多语言收藏本主词条统一保存外语：若原文偏中文而译文偏外语，则自动互换。
 */
export function resolveLearningPair(text, translation, langHint) {
  const src = String(text || "").trim()
  const dst = String(translation || "").trim()
  if (src && dst && looksMostlyChinese(src) && !looksMostlyChinese(dst)) {
    return {
      text: dst,
      translation: src,
      lang: detectStudyLang(dst, langHint),
    }
  }
  return {
    text: src,
    translation: dst,
    lang: detectStudyLang(src, langHint),
  }
}

export const resolveEnglishPair = resolveLearningPair

function makeEntryId() {
  return `nb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function sanitizeEntry(raw) {
  if (!raw || typeof raw !== "object") return null
  const text = String(raw.text || "").trim()
  if (!text) return null
  const now = new Date().toISOString()
  const lang = SUPPORTED_LANGS.has(raw.lang) ? raw.lang : detectStudyLang(text)
  return {
    id: String(raw.id || makeEntryId()),
    lang,
    kind:
      raw.kind === "sentence" || raw.kind === "word"
        ? raw.kind
        : inferEntryKind(text, lang),
    text,
    translation: String(raw.translation || "").trim(),
    note: String(raw.note || "").trim(),
    mastered: Boolean(raw.mastered),
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
  }
}

export async function loadNotebook(storage = berth.storage) {
  const raw = await storage.get(NOTEBOOK_KEY)
  if (!Array.isArray(raw)) return []
  return raw.map(sanitizeEntry).filter(Boolean)
}

export async function saveNotebook(items, storage = berth.storage) {
  const trimmed = items.slice(0, MAX_NOTEBOOK_ITEMS)
  await storage.set(NOTEBOOK_KEY, trimmed)
  return trimmed
}

export async function findByText(text, storage = berth.storage) {
  const key = normalizeEntryKey(text)
  if (!key) return null
  const items = await loadNotebook(storage)
  return items.find((item) => normalizeEntryKey(item.text) === key) || null
}

export async function upsertEntry(payload, storage = berth.storage) {
  const pair =
    payload?.preserveOrder === true
      ? {
          text: String(payload?.text || "").trim(),
          translation: String(payload?.translation || "").trim(),
          lang: detectStudyLang(payload?.text, payload?.lang),
        }
      : resolveLearningPair(payload?.text, payload?.translation, payload?.lang)
  if (!pair.text) throw new Error("Empty text")

  const items = await loadNotebook(storage)
  const key = normalizeEntryKey(pair.text)
  const now = new Date().toISOString()
  const existingIdx = items.findIndex(
    (item) => normalizeEntryKey(item.text) === key
  )

  if (existingIdx >= 0) {
    const prev = items[existingIdx]
    const nextLang = normalizeStudyLang(payload?.lang) || prev.lang || pair.lang
    const updated = {
      ...prev,
      lang: nextLang,
      text: pair.text,
      translation: pair.translation || prev.translation,
      note: typeof payload?.note === "string" ? payload.note.trim() : prev.note,
      kind:
        payload?.kind === "word" || payload?.kind === "sentence"
          ? payload.kind
          : prev.kind,
      updatedAt: now,
    }
    const next = [updated, ...items.filter((_, idx) => idx !== existingIdx)]
    await saveNotebook(next, storage)
    return { item: updated, created: false, items: next }
  }

  const created = {
    id: makeEntryId(),
    lang: pair.lang,
    kind:
      payload?.kind === "word" || payload?.kind === "sentence"
        ? payload.kind
        : inferEntryKind(pair.text, pair.lang),
    text: pair.text,
    translation: pair.translation,
    note: typeof payload?.note === "string" ? payload.note.trim() : "",
    mastered: false,
    createdAt: now,
    updatedAt: now,
  }
  const next = [created, ...items]
  await saveNotebook(next, storage)
  return { item: created, created: true, items: next }
}

export async function updateEntry(id, patch, storage = berth.storage) {
  const targetId = String(id || "").trim()
  if (!targetId) throw new Error("Missing entry id")
  const items = await loadNotebook(storage)
  const idx = items.findIndex((item) => item.id === targetId)
  if (idx < 0) throw new Error("Entry not found")

  const prev = items[idx]
  const nextText =
    typeof patch?.text === "string" && patch.text.trim()
      ? patch.text.trim()
      : prev.text
  const nextLang = normalizeStudyLang(patch?.lang) || prev.lang
  const updated = {
    ...prev,
    lang: nextLang,
    text: nextText,
    translation:
      typeof patch?.translation === "string"
        ? patch.translation.trim()
        : prev.translation,
    note: typeof patch?.note === "string" ? patch.note.trim() : prev.note,
    kind:
      patch?.kind === "word" || patch?.kind === "sentence"
        ? patch.kind
        : prev.kind,
    mastered:
      typeof patch?.mastered === "boolean" ? patch.mastered : prev.mastered,
    updatedAt: new Date().toISOString(),
  }
  const next = items.slice()
  next[idx] = updated
  await saveNotebook(next, storage)
  return { item: updated, items: next }
}

export async function toggleMastered(id, storage = berth.storage) {
  const targetId = String(id || "").trim()
  if (!targetId) throw new Error("Missing entry id")
  const items = await loadNotebook(storage)
  const target = items.find((item) => item.id === targetId)
  if (!target) throw new Error("Entry not found")
  return updateEntry(targetId, { mastered: !target.mastered }, storage)
}

export async function removeEntry(id, storage = berth.storage) {
  const targetId = String(id || "").trim()
  if (!targetId) throw new Error("Missing entry id")
  const items = await loadNotebook(storage)
  const next = items.filter((item) => item.id !== targetId)
  await saveNotebook(next, storage)
  return { removed: next.length !== items.length, items: next }
}
