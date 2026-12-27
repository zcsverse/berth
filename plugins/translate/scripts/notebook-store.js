// 多语言学习收藏本存储模块：负责语言识别、单词/句子归类、去重与读写。
// 一条收藏一个文件（`storage` 的条目，tool.json `sharedData` 声明共享）：几台设备同时加、改不同的条目互不覆盖。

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
    ...(typeof raw.savedAt === "string" ? { savedAt: raw.savedAt } : {}),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
  }
}

const savedAt = (item) => item.savedAt || item.createdAt

/** 最近收藏的在前；各设备排出来一样。 */
const byRecency = (a, b) =>
  savedAt(b).localeCompare(savedAt(a)) || a.id.localeCompare(b.id)

/** Berth 0.45 及更早没有条目接口，整本存一个键。发布一段时间、插件要求 0.46 后删掉这个分支。 */
const hasEntries = (storage) => typeof storage.entries === "function"

export async function loadNotebook(storage = berth.storage) {
  const legacy = await storage.get(NOTEBOOK_KEY)
  const old = (Array.isArray(legacy) ? legacy : [])
    .map(sanitizeEntry)
    .filter(Boolean)
  if (!hasEntries(storage)) return old
  if (legacy !== undefined) {
    // 旧版存的那一整份拆成条目；都写好了才删旧的，中途断了下次接着来。
    const known = new Set(
      (await storage.entries(NOTEBOOK_KEY)).map((entry) => entry.id)
    )
    for (const item of old)
      if (!known.has(item.id))
        await storage.putEntry(NOTEBOOK_KEY, item.id, item)
    await storage.remove(NOTEBOOK_KEY)
  }
  const items = (await storage.entries(NOTEBOOK_KEY))
    .map(({ id, value }) => sanitizeEntry({ ...value, id }))
    .filter(Boolean)
  return (await mergeSameText(items, storage)).sort(byRecency)
}

/**
 * 几台设备各收藏过同一个词：留最近改的，它没填的译文、笔记用另一条补上，多出来的删掉。
 * 每台设备算出来一样，同时做也不冲突。
 */
async function mergeSameText(items, storage) {
  const kept = new Map()
  const newestFirst = [...items].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
  )
  for (const item of newestFirst) {
    const key = normalizeEntryKey(item.text)
    const first = kept.get(key)
    if (!first) {
      kept.set(key, item)
      continue
    }
    if (
      (!first.translation && item.translation) ||
      (!first.note && item.note)
    ) {
      first.translation ||= item.translation
      first.note ||= item.note
      await storage.putEntry(NOTEBOOK_KEY, first.id, first)
    }
    await storage.removeEntry(NOTEBOOK_KEY, item.id)
  }
  return [...kept.values()]
}

/** 存下改过的 `item`，返回更新后的整本；超出上限的从最早收藏的删起。 */
async function saveEntry(item, items, storage) {
  const next = [item, ...items.filter((other) => other.id !== item.id)].sort(
    byRecency
  )
  const kept = next.slice(0, MAX_NOTEBOOK_ITEMS)
  if (hasEntries(storage)) {
    await storage.putEntry(NOTEBOOK_KEY, item.id, item)
    for (const old of next.slice(MAX_NOTEBOOK_ITEMS))
      await storage.removeEntry(NOTEBOOK_KEY, old.id)
  } else {
    await storage.set(NOTEBOOK_KEY, kept)
  }
  return kept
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
      savedAt: now,
      updatedAt: now,
    }
    const next = await saveEntry(updated, items, storage)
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
  const next = await saveEntry(created, items, storage)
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
  const next = await saveEntry(updated, items, storage)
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
  if (hasEntries(storage)) await storage.removeEntry(NOTEBOOK_KEY, targetId)
  else await storage.set(NOTEBOOK_KEY, next)
  return { removed: next.length !== items.length, items: next }
}
