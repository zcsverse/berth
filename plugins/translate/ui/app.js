// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 多语言学习侧栏工作台：单词复习、句子跟读、语法纠错与语音设置。

const STUDY_LANGS = ["en", "ja", "ko", "fr", "de", "es", "other"]

const LANG_LABELS = {
  "zh-CN": {
    auto: "自动",
    allLangs: "全部语言",
    "zh-CN": "中文",
    en: "英语",
    ja: "日语",
    ko: "韩语",
    fr: "法语",
    de: "德语",
    es: "西班牙语",
    other: "其他",
  },
  en: {
    auto: "Auto",
    allLangs: "All langs",
    "zh-CN": "Chinese",
    en: "English",
    ja: "Japanese",
    ko: "Korean",
    fr: "French",
    de: "German",
    es: "Spanish",
    other: "Other",
  },
}

const SPEECH_LANG_OPTIONS = {
  "zh-CN": [
    { value: "auto", label: "自动识别" },
    { value: "en-US", label: "英语（美式）" },
    { value: "en-GB", label: "英语（英式）" },
    { value: "ja-JP", label: "日语" },
    { value: "ko-KR", label: "韩语" },
    { value: "zh-CN", label: "中文" },
    { value: "fr-FR", label: "法语" },
    { value: "de-DE", label: "德语" },
    { value: "es-ES", label: "西班牙语" },
  ],
  en: [
    { value: "auto", label: "Auto detect" },
    { value: "en-US", label: "English (US)" },
    { value: "en-GB", label: "English (UK)" },
    { value: "ja-JP", label: "Japanese" },
    { value: "ko-KR", label: "Korean" },
    { value: "zh-CN", label: "Chinese" },
    { value: "fr-FR", label: "French" },
    { value: "de-DE", label: "German" },
    { value: "es-ES", label: "Spanish" },
  ],
}

const SPEECH_SAMPLES = {
  auto: "Hello! Welcome to Berth language study.",
  "en-US": "Hello! Welcome to Berth language study.",
  "en-GB": "Good evening! Shall we practise British pronunciation?",
  "ja-JP": "こんにちは、今日はとてもいい天気ですね。",
  "ko-KR": "안녕하세요, 오늘도 즐겁게 공부해 봐요.",
  "zh-CN": "你好，欢迎使用多语言学习语音朗读。",
  "fr-FR": "Bonjour, ravi de vous rencontrer aujourd'hui.",
  "de-DE": "Hallo, schön dich heute zu treffen.",
  "es-ES": "Hola, me alegro mucho de verte hoy.",
}

const LANG_BADGE = {
  en: "EN",
  ja: "JA",
  ko: "KO",
  fr: "FR",
  de: "DE",
  es: "ES",
  other: "—",
}

const TEXT = {
  "zh-CN": {
    tabWords: "单词",
    tabSentences: "句子",
    tabGrammar: "纠错",
    tabSpeech: "语音",
    copy: "复制",
    saved: "已收藏",
    speak: "朗读",
    speaking: "停止",
    checkGrammar: "语法纠错",
    searchWordsPlaceholder: "搜索单词、释义或笔记…",
    searchSentencesPlaceholder: "搜索句子、译文或笔记…",
    addEntry: "新增",
    all: "全部",
    word: "单词",
    sentence: "句子",
    learning: "学习中",
    mastered: "已掌握",
    hideMeaning: "隐藏释义",
    hideTranslation: "隐藏译文",
    wordPlaceholder: "输入外语单词或短语",
    sentencePlaceholder: "输入外语句子",
    meaningPlaceholder: "释义",
    translationPlaceholder: "译文",
    notePlaceholder: "笔记 / 读音 / 例句（可选）",
    confirmSave: "保存",
    cancel: "取消",
    markMastered: "标为已掌握",
    markLearning: "标为学习中",
    delete: "删除",
    grammarPlaceholder: "输入要检查的句子或段落（英 / 日 / 韩等）…",
    grammarAction: "检查语法",
    checking: "检查中…",
    correctedLabel: "修正版本",
    copyCorrected: "复制修正",
    saveCorrected: "收藏到句子",
    noIssues: "未发现语法问题",
    speechEngine: "语音引擎",
    speechAuto: "自动（在线语音优先）",
    speechYoudao: "有道发音",
    speechGoogle: "Google 语音",
    speechOpenai: "OpenAI 兼容语音",
    speechBrowser: "系统朗读（离线）",
    speechLang: "朗读语言",
    speechVoice: "声音",
    speechDefaultVoice: "默认声音",
    speechNoBrowserVoices: "当前系统未检测到本地语音包",
    speechAccent: "英语口音",
    accentUS: "美式（US）",
    accentUK: "英式（UK）",
    speechRate: "朗读语速",
    speechAutoPlay: "划词翻译后自动朗读",
    speechOpenaiModel: "OpenAI 语音模型",
    speechPreviewPlaceholder: "输入试听文本…",
    speechPreviewAction: "试听",
  },
  en: {
    tabWords: "Words",
    tabSentences: "Sentences",
    tabGrammar: "Grammar",
    tabSpeech: "Voice",
    copy: "Copy",
    saved: "Saved",
    speak: "Speak",
    speaking: "Stop",
    checkGrammar: "Grammar",
    searchWordsPlaceholder: "Search words, meanings, notes…",
    searchSentencesPlaceholder: "Search sentences, translations, notes…",
    addEntry: "Add",
    all: "All",
    word: "Word",
    sentence: "Sentence",
    learning: "Learning",
    mastered: "Mastered",
    hideMeaning: "Hide meaning",
    hideTranslation: "Hide translation",
    wordPlaceholder: "Word or phrase",
    sentencePlaceholder: "Sentence",
    meaningPlaceholder: "Meaning",
    translationPlaceholder: "Translation",
    notePlaceholder: "Note / reading / example (optional)",
    confirmSave: "Save",
    cancel: "Cancel",
    markMastered: "Mark mastered",
    markLearning: "Mark learning",
    delete: "Delete",
    grammarPlaceholder: "Enter text to check (EN / JA / KO…)…",
    grammarAction: "Check",
    checking: "Checking…",
    correctedLabel: "Corrected",
    copyCorrected: "Copy",
    saveCorrected: "Save to sentences",
    noIssues: "No grammar issues",
    speechEngine: "Voice engine",
    speechAuto: "Auto (online + fallback)",
    speechYoudao: "Youdao Voice",
    speechGoogle: "Google TTS",
    speechOpenai: "OpenAI-compatible TTS",
    speechBrowser: "System speech (offline)",
    speechLang: "Speech language",
    speechVoice: "Voice",
    speechDefaultVoice: "Default voice",
    speechNoBrowserVoices: "No system speech voices detected",
    speechAccent: "English accent",
    accentUS: "American (US)",
    accentUK: "British (UK)",
    speechRate: "Speech speed",
    speechAutoPlay: "Auto-speak after translation",
    speechOpenaiModel: "OpenAI TTS model",
    speechPreviewPlaceholder: "Enter sample text…",
    speechPreviewAction: "Test voice",
  },
}

const OPENAI_VOICES = [
  "alloy",
  "ash",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
]

const SPEECH_RATES = ["0.75", "0.9", "1.0", "1.15", "1.25", "1.5"]

/**
 * @typedef {{
 *   id: string
 *   lang: string
 *   kind: "word" | "sentence"
 *   text: string
 *   translation: string
 *   note: string
 *   mastered: boolean
 *   createdAt: string
 *   updatedAt: string
 * }} NotebookItem
 */

const state = {
  locale: "zh-CN",
  tab: /** @type {"words" | "sentences" | "grammar"} */ ("words"),
  // 语音设置（与设置页共享 storage "settings"，只读消费）
  speechSettings: {
    ttsProvider: "auto",
    ttsLang: "auto",
    ttsAccent: "en-US",
    ttsRate: "1.0",
    ttsAutoPlay: false,
    ttsBrowserVoice: "",
    ttsOpenaiModel: "tts-1",
    ttsOpenaiVoice: "nova",
  },
  speakingKey: /** @type {string | null} */ (null),
  speechError: "",
  // 单词 / 句子收藏本状态
  items: /** @type {NotebookItem[]} */ ([]),
  notebookLoading: false,
  notebookError: "",
  search: "",
  langFilter: "all",
  statusFilter: /** @type {"all" | "learning" | "mastered"} */ ("all"),
  hideTranslation: false,
  revealedIds: new Set(),
  expandedId: /** @type {string | null} */ (null),
  showAddForm: false,
  draftLang: "auto",
  draftText: "",
  draftTranslation: "",
  draftNote: "",
  editLang: "en",
  editKind: /** @type {"word" | "sentence"} */ ("word"),
  editTranslation: "",
  editNote: "",
  // 语法纠错状态
  grammarInput: "",
  grammarLang: "auto",
  grammarLoading: false,
  grammarError: "",
  grammarResult: /** @type {null | {
    engine: string
    engineLabel: string
    lang: string
    original: string
    corrected: string
    hasIssues: boolean
    summary: string
    issues: Array<{ original: string; suggestion: string; category: string; explanation: string }>
    saved: boolean
  }} */ (null),
}

function isZh() {
  return state.locale.toLowerCase().startsWith("zh")
}

function t(key) {
  const dict = isZh() ? TEXT["zh-CN"] : TEXT.en
  return dict[key] || TEXT.en[key] || key
}

function langLabel(code) {
  const dict = isZh() ? LANG_LABELS["zh-CN"] : LANG_LABELS.en
  return dict[code] || code
}

function normalizeKey(text) {
  return String(text || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
}

function isInNotebook(text) {
  const key = normalizeKey(text)
  if (!key) return false
  return state.items.some((item) => normalizeKey(item.text) === key)
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === "class") {
      node.className = String(v)
    } else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v)
    } else if (k === "value") {
      Object.assign(node, { value: String(v) })
    } else if (k === "selected" && v === true) {
      Object.assign(node, { selected: true })
    } else if (k === "checked") {
      Object.assign(node, { checked: Boolean(v) })
    } else if (k === "disabled" && v === true) {
      Object.assign(node, { disabled: true })
    } else {
      node.setAttribute(k, String(v))
    }
  }
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue
    node.append(
      typeof child === "string" ? document.createTextNode(child) : child
    )
  }
  return node
}

function selectEl(options, value, onChange) {
  return el(
    "select",
    {
      onChange: (e) => onChange(e.target.value),
    },
    options.map((opt) =>
      el(
        "option",
        { value: opt.value, selected: opt.value === value },
        opt.label
      )
    )
  )
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const area = document.createElement("textarea")
    area.value = text
    area.style.position = "fixed"
    area.style.opacity = "0"
    document.body.appendChild(area)
    area.select()
    document.execCommand("copy")
    area.remove()
  }
}

let activeAudio = /** @type {HTMLAudioElement | null} */ (null)
let activeAudioUrl = /** @type {string | null} */ (null)
let speechGeneration = 0
const audioCache = new Map()
const MAX_AUDIO_CACHE = 30

function base64ToBlobUrl(base64, mimeType) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }))
}

function speakerIconSvg(active) {
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "2")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  const poly = document.createElementNS(ns, "polygon")
  poly.setAttribute("points", "11 5 6 9 2 9 2 15 6 15 11 19 11 5")
  svg.append(poly)
  const p1 = document.createElementNS(ns, "path")
  p1.setAttribute("d", "M15.54 8.46a5 5 0 0 1 0 7.07")
  svg.append(p1)
  if (active) {
    const p2 = document.createElementNS(ns, "path")
    p2.setAttribute("d", "M19.07 4.93a10 10 0 0 1 0 14.14")
    svg.append(p2)
  }
  return svg
}

function refreshBrowserVoices() {
  if (
    typeof window === "undefined" ||
    !("speechSynthesis" in window) ||
    typeof window.speechSynthesis?.getVoices !== "function"
  ) {
    state.browserVoices = []
    return
  }
  state.browserVoices = window.speechSynthesis.getVoices() || []
}

function stopSpeaking(shouldRender = false) {
  speechGeneration += 1
  if (activeAudio) {
    try {
      activeAudio.pause()
      activeAudio.src = ""
    } catch {
      // 忽略释放错误
    }
    activeAudio = null
  }
  if (activeAudioUrl) {
    try {
      URL.revokeObjectURL(activeAudioUrl)
    } catch {
      // 忽略释放错误
    }
    activeAudioUrl = null
  }
  if (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.speechSynthesis?.cancel === "function"
  ) {
    try {
      window.speechSynthesis.cancel()
    } catch {
      // 忽略系统朗读停止错误
    }
  }
  const changed = state.speakingKey !== null
  state.speakingKey = null
  if (shouldRender && changed) render()
}

function playDataAudio(base64, mimeType, rate, gen) {
  return new Promise((resolve, reject) => {
    const blobUrl = base64ToBlobUrl(base64, mimeType)
    const audio = new Audio(blobUrl)
    const numRate = Number(rate)
    audio.playbackRate = Number.isFinite(numRate)
      ? Math.min(2, Math.max(0.5, numRate))
      : 1
    activeAudio = audio
    activeAudioUrl = blobUrl
    const cleanup = () => {
      if (activeAudio === audio) activeAudio = null
      if (activeAudioUrl === blobUrl) {
        URL.revokeObjectURL(blobUrl)
        activeAudioUrl = null
      }
    }
    audio.onended = () => {
      cleanup()
      resolve()
    }
    audio.onerror = () => {
      cleanup()
      reject(new Error("Audio playback failed"))
    }
    void audio.play().catch((err) => {
      cleanup()
      if (gen !== speechGeneration) {
        resolve()
      } else {
        reject(err)
      }
    })
  })
}

function playBrowserSpeech(text, lang, rate, voiceName, gen) {
  return new Promise((resolve, reject) => {
    if (
      typeof window === "undefined" ||
      !("speechSynthesis" in window) ||
      typeof SpeechSynthesisUtterance === "undefined"
    ) {
      reject(new Error("System speech synthesis is unavailable"))
      return
    }
    const utterance = new SpeechSynthesisUtterance(text)
    if (lang) utterance.lang = lang
    const numRate = Number(rate)
    utterance.rate = Number.isFinite(numRate)
      ? Math.min(2, Math.max(0.5, numRate))
      : 1
    const voices = window.speechSynthesis.getVoices?.() || []
    const preferred = String(voiceName || "").trim()
    if (voices.length > 0) {
      let matched = preferred
        ? voices.find((v) => v.name === preferred || v.voiceURI === preferred)
        : undefined
      if (!matched && lang) {
        const lower = lang.toLowerCase()
        const base = lower.split("-")[0]
        matched =
          voices.find((v) => v.lang.toLowerCase() === lower) ||
          voices.find((v) => v.lang.toLowerCase().startsWith(base))
      }
      if (matched) utterance.voice = matched
    }
    utterance.onend = () => resolve()
    utterance.onerror = (ev) => {
      if (
        gen !== speechGeneration ||
        ev.error === "canceled" ||
        ev.error === "interrupted"
      ) {
        resolve()
      } else {
        reject(new Error(ev.error || "System speech failed"))
      }
    }
    window.speechSynthesis.speak(utterance)
  })
}

async function speakText(key, text, langHint) {
  const trimmed = String(text || "").trim()
  if (!trimmed) return
  if (state.speakingKey === key) {
    stopSpeaking(true)
    return
  }
  stopSpeaking(false)
  const gen = speechGeneration
  state.speakingKey = key
  state.speechError = ""
  render()

  try {
    const s = state.speechSettings
    const cacheKey = `${s.ttsProvider}|${s.ttsLang}|${s.ttsAccent}|${s.ttsBrowserVoice}|${s.ttsOpenaiModel}|${s.ttsOpenaiVoice}|${s.ttsRate}|${langHint || ""}|${trimmed}`
    let res = audioCache.get(cacheKey)
    if (!res) {
      res = await berth.scripts.run("scripts/tts.js", {
        text: trimmed,
        lang: langHint && langHint !== "auto" ? langHint : undefined,
      })
      if (res?.mode === "audio" && res?.audio?.base64) {
        if (audioCache.size >= MAX_AUDIO_CACHE) {
          const oldest = audioCache.keys().next().value
          if (oldest !== undefined) audioCache.delete(oldest)
        }
        audioCache.set(cacheKey, res)
      }
    }
    if (gen !== speechGeneration) return
    if (res?.audio?.base64) {
      await playDataAudio(
        res.audio.base64,
        res.audio.mimeType || "audio/mpeg",
        res.rate ?? s.ttsRate,
        gen
      )
    } else if (res?.speak?.text) {
      await playBrowserSpeech(
        res.speak.text,
        res.speak.lang || "",
        res.speak.rate ?? s.ttsRate,
        res.speak.voice || s.ttsBrowserVoice,
        gen
      )
    }
  } catch (err) {
    if (gen === speechGeneration) {
      state.speechError = err?.message || String(err)
    }
  } finally {
    if (gen === speechGeneration) {
      state.speakingKey = null
      render()
    }
  }
}

async function loadSpeechSettings() {
  try {
    const stored = (await berth.storage.get("settings")) || {}
    const next = {
      ttsProvider: String(stored.ttsProvider || "auto"),
      ttsLang: String(stored.ttsLang || "auto"),
      ttsAccent: String(stored.ttsAccent || "en-US"),
      ttsRate: String(stored.ttsRate || "1.0"),
      ttsAutoPlay: Boolean(stored.ttsAutoPlay),
      ttsBrowserVoice: String(stored.ttsBrowserVoice || ""),
      ttsOpenaiModel: String(stored.ttsOpenaiModel || "tts-1"),
      ttsOpenaiVoice: String(stored.ttsOpenaiVoice || "nova"),
    }
    if (JSON.stringify(next) !== JSON.stringify(state.speechSettings)) {
      audioCache.clear()
      state.speechSettings = next
    }
  } catch {
    // 读取失败时保留默认值
  }
}

async function loadNotebook() {
  state.notebookLoading = true
  state.notebookError = ""
  try {
    const res = await berth.scripts.run("scripts/notebook.js", {
      action: "list",
    })
    state.items = Array.isArray(res?.items) ? res.items : []
  } catch (err) {
    state.notebookError = err?.message || String(err)
  } finally {
    state.notebookLoading = false
    render()
  }
}

async function savePairToNotebook(text, translation, note = "", lang, kind) {
  const res = await berth.scripts.run("scripts/notebook.js", {
    action: "save",
    text,
    translation,
    note,
    kind,
    lang: lang && lang !== "auto" ? lang : undefined,
  })
  if (Array.isArray(res?.items)) {
    state.items = res.items
  }
  return res
}

async function runGrammarCheck() {
  const text = state.grammarInput.trim()
  if (!text || state.grammarLoading) return
  state.grammarLoading = true
  state.grammarError = ""
  render()
  try {
    const res = await berth.scripts.run("scripts/grammar.js", {
      text,
      lang: state.grammarLang,
      locale: state.locale,
    })
    state.grammarResult = {
      ...res,
      saved: isInNotebook(res?.corrected || text),
    }
  } catch (err) {
    state.grammarError = err?.message || String(err)
    state.grammarResult = null
  } finally {
    state.grammarLoading = false
    render()
  }
}

function getFilteredItems(kind) {
  const q = state.search.trim().toLowerCase()
  return state.items.filter((item) => {
    if (item.kind !== kind) return false
    if (state.langFilter !== "all" && item.lang !== state.langFilter) {
      return false
    }
    if (state.statusFilter === "learning" && item.mastered) return false
    if (state.statusFilter === "mastered" && !item.mastered) return false
    if (!q) return true
    return (
      item.text.toLowerCase().includes(q) ||
      item.translation.toLowerCase().includes(q) ||
      item.note.toLowerCase().includes(q)
    )
  })
}

function renderCollectionTab(kind) {
  const isSentence = kind === "sentence"
  const root = el("div", { class: "col" })

  // 搜索栏 + 新增按钮
  root.append(
    el("div", { class: "row" }, [
      el("input", {
        type: "search",
        class: "grow",
        placeholder: isSentence
          ? t("searchSentencesPlaceholder")
          : t("searchWordsPlaceholder"),
        value: state.search,
        onInput: (e) => {
          state.search = e.target.value
          render()
        },
      }),
      el(
        "button",
        {
          type: "button",
          class: state.showAddForm ? "active" : "",
          onClick: () => {
            state.showAddForm = !state.showAddForm
            render()
          },
        },
        `+ ${t("addEntry")}`
      ),
    ])
  )

  // 语言 + 状态筛选条 + 隐藏释义/译文自测开关
  const langFilterOptions = [
    { value: "all", label: langLabel("allLangs") },
    ...STUDY_LANGS.map((code) => ({ value: code, label: langLabel(code) })),
  ]

  root.append(
    el("div", { class: "row-between wrap" }, [
      el("div", { class: "row wrap" }, [
        selectEl(langFilterOptions, state.langFilter, (val) => {
          state.langFilter = val
          render()
        }),
        el("div", { class: "segmented" }, [
          .../** @type {const} */ (["all", "learning", "mastered"]).map((s) =>
            el(
              "button",
              {
                type: "button",
                class: state.statusFilter === s ? "active" : "",
                onClick: () => {
                  state.statusFilter = s
                  render()
                },
              },
              t(s)
            )
          ),
        ]),
      ]),
      el(
        "button",
        {
          type: "button",
          class: state.hideTranslation ? "active" : "",
          onClick: () => {
            state.hideTranslation = !state.hideTranslation
            state.revealedIds.clear()
            render()
          },
        },
        isSentence ? t("hideTranslation") : t("hideMeaning")
      ),
    ])
  )

  // 手动新增表单
  if (state.showAddForm) {
    const draftLangOptions = [
      { value: "auto", label: langLabel("auto") },
      ...STUDY_LANGS.map((code) => ({ value: code, label: langLabel(code) })),
    ]
    root.append(
      el("div", { class: "form-box" }, [
        isSentence
          ? el("textarea", {
              placeholder: t("sentencePlaceholder"),
              value: state.draftText,
              onInput: (e) => {
                state.draftText = e.target.value
              },
            })
          : el("div", { class: "row" }, [
              el("input", {
                type: "text",
                class: "grow",
                placeholder: t("wordPlaceholder"),
                value: state.draftText,
                onInput: (e) => {
                  state.draftText = e.target.value
                },
              }),
              selectEl(draftLangOptions, state.draftLang, (val) => {
                state.draftLang = val
              }),
            ]),
        el("div", { class: "row" }, [
          el("input", {
            type: "text",
            class: "grow",
            placeholder: isSentence
              ? t("translationPlaceholder")
              : t("meaningPlaceholder"),
            value: state.draftTranslation,
            onInput: (e) => {
              state.draftTranslation = e.target.value
            },
          }),
          isSentence
            ? selectEl(draftLangOptions, state.draftLang, (val) => {
                state.draftLang = val
              })
            : null,
        ]),
        el("input", {
          type: "text",
          placeholder: t("notePlaceholder"),
          value: state.draftNote,
          onInput: (e) => {
            state.draftNote = e.target.value
          },
        }),
        el("div", { class: "row" }, [
          el(
            "button",
            {
              type: "button",
              class: "primary",
              onClick: async () => {
                if (!state.draftText.trim()) return
                try {
                  await savePairToNotebook(
                    state.draftText.trim(),
                    state.draftTranslation.trim(),
                    state.draftNote.trim(),
                    state.draftLang,
                    kind
                  )
                  state.draftText = ""
                  state.draftTranslation = ""
                  state.draftNote = ""
                  state.draftLang = "auto"
                  state.showAddForm = false
                  render()
                } catch (err) {
                  state.notebookError = err?.message || String(err)
                  render()
                }
              },
            },
            t("confirmSave")
          ),
          el(
            "button",
            {
              type: "button",
              onClick: () => {
                state.showAddForm = false
                render()
              },
            },
            t("cancel")
          ),
        ]),
      ])
    )
  }

  if (state.notebookError || state.speechError) {
    root.append(
      el("div", { class: "error" }, state.notebookError || state.speechError)
    )
  }

  const filtered = getFilteredItems(kind)
  if (filtered.length > 0) {
    const editLangOptions = STUDY_LANGS.map((code) => ({
      value: code,
      label: langLabel(code),
    }))
    const editKindOptions = [
      { value: "word", label: t("word") },
      { value: "sentence", label: t("sentence") },
    ]
    const list = el("div", { class: "list" })
    for (const item of filtered) {
      const isExpanded = state.expandedId === item.id
      const isMasked =
        state.hideTranslation && !isExpanded && !state.revealedIds.has(item.id)
      const speakKey = `item:${item.id}`

      const itemNode = el("div", { class: "list-item" })
      const row = el(
        "div",
        {
          class: `list-row${item.mastered ? " mastered" : ""}${isSentence ? " sentence-row" : ""}`,
          onClick: () => {
            if (state.hideTranslation && !state.revealedIds.has(item.id)) {
              state.revealedIds.add(item.id)
              render()
              return
            }
            if (isExpanded) {
              state.expandedId = null
            } else {
              state.expandedId = item.id
              state.editLang = item.lang || "en"
              state.editKind = item.kind || kind
              state.editTranslation = item.translation
              state.editNote = item.note
            }
            render()
          },
        },
        [
          el("div", { class: "entry-main" }, [
            el(
              "div",
              { class: `entry-text${isSentence ? " sentence-text" : ""}` },
              item.text
            ),
            item.translation
              ? el(
                  "div",
                  { class: `entry-sub${isMasked ? " masked" : ""}` },
                  item.translation
                )
              : null,
            isSentence && item.note && !isExpanded
              ? el("div", { class: "entry-note" }, item.note)
              : null,
          ]),
          el(
            "button",
            {
              type: "button",
              class: `ghost icon-btn${state.speakingKey === speakKey ? " active" : ""}`,
              title:
                state.speakingKey === speakKey ? t("speaking") : t("speak"),
              onClick: (e) => {
                e.stopPropagation()
                void speakText(speakKey, item.text, item.lang)
              },
            },
            [speakerIconSvg(state.speakingKey === speakKey)]
          ),
          el("span", { class: "badge" }, LANG_BADGE[item.lang] || item.lang),
          item.mastered ? el("span", { class: "badge ok" }, "✓") : null,
        ]
      )
      itemNode.append(row)

      if (isExpanded) {
        itemNode.append(
          el("div", { class: "entry-detail" }, [
            el("div", { class: "row wrap" }, [
              el("input", {
                type: "text",
                class: "grow",
                placeholder: isSentence
                  ? t("translationPlaceholder")
                  : t("meaningPlaceholder"),
                value: state.editTranslation,
                onInput: (e) => {
                  state.editTranslation = e.target.value
                },
              }),
              selectEl(editLangOptions, state.editLang, (val) => {
                state.editLang = val
              }),
              selectEl(editKindOptions, state.editKind, (val) => {
                state.editKind = /** @type {"word" | "sentence"} */ (val)
              }),
            ]),
            el("input", {
              type: "text",
              placeholder: t("notePlaceholder"),
              value: state.editNote,
              onInput: (e) => {
                state.editNote = e.target.value
              },
            }),
            el("div", { class: "row-between wrap" }, [
              el("div", { class: "row wrap" }, [
                el(
                  "button",
                  {
                    type: "button",
                    class: "primary",
                    onClick: async () => {
                      const res = await berth.scripts.run(
                        "scripts/notebook.js",
                        {
                          action: "update",
                          id: item.id,
                          lang: state.editLang,
                          kind: state.editKind,
                          translation: state.editTranslation,
                          note: state.editNote,
                        }
                      )
                      if (Array.isArray(res?.items)) state.items = res.items
                      state.expandedId = null
                      render()
                    },
                  },
                  t("confirmSave")
                ),
                el(
                  "button",
                  {
                    type: "button",
                    onClick: async () => {
                      const res = await berth.scripts.run(
                        "scripts/notebook.js",
                        {
                          action: "toggleMastered",
                          id: item.id,
                        }
                      )
                      if (Array.isArray(res?.items)) state.items = res.items
                      render()
                    },
                  },
                  item.mastered ? t("markLearning") : t("markMastered")
                ),
                isSentence
                  ? el(
                      "button",
                      {
                        type: "button",
                        onClick: () => {
                          state.grammarInput = item.text
                          state.grammarLang = item.lang || "auto"
                          void switchTab("grammar")
                          void runGrammarCheck()
                        },
                      },
                      t("checkGrammar")
                    )
                  : null,
                el(
                  "button",
                  {
                    type: "button",
                    onClick: () => void copyText(item.text),
                  },
                  t("copy")
                ),
              ]),
              el(
                "button",
                {
                  type: "button",
                  class: "danger",
                  onClick: async () => {
                    const res = await berth.scripts.run("scripts/notebook.js", {
                      action: "remove",
                      id: item.id,
                    })
                    if (Array.isArray(res?.items)) state.items = res.items
                    if (state.expandedId === item.id) state.expandedId = null
                    render()
                  },
                },
                t("delete")
              ),
            ]),
          ])
        )
      }

      list.append(itemNode)
    }
    root.append(list)
  }

  return root
}

function renderGrammarTab() {
  const root = el("div", { class: "col" })

  root.append(
    el("textarea", {
      placeholder: t("grammarPlaceholder"),
      value: state.grammarInput,
      onInput: (e) => {
        state.grammarInput = e.target.value
      },
      onKeydown: (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault()
          void runGrammarCheck()
        }
      },
    })
  )

  const grammarLangOptions = [
    { value: "auto", label: langLabel("auto") },
    { value: "en", label: langLabel("en") },
    { value: "ja", label: langLabel("ja") },
    { value: "ko", label: langLabel("ko") },
    { value: "fr", label: langLabel("fr") },
    { value: "de", label: langLabel("de") },
    { value: "es", label: langLabel("es") },
  ]

  root.append(
    el("div", { class: "row-between wrap" }, [
      el("div", { class: "row" }, [
        el(
          "button",
          {
            type: "button",
            class: "primary",
            disabled: state.grammarLoading,
            onClick: () => void runGrammarCheck(),
          },
          state.grammarLoading ? t("checking") : t("grammarAction")
        ),
        selectEl(grammarLangOptions, state.grammarLang, (val) => {
          state.grammarLang = val
        }),
      ]),
      state.grammarResult?.engineLabel
        ? el("span", { class: "muted small" }, state.grammarResult.engineLabel)
        : null,
    ])
  )

  if (state.grammarError || state.speechError) {
    root.append(
      el("div", { class: "error" }, state.grammarError || state.speechError)
    )
  }

  if (state.grammarResult) {
    const r = state.grammarResult
    const section = el("div", { class: "section" })

    section.append(
      el("div", { class: "row-between" }, [
        el("span", { class: "small muted" }, r.summary || t("correctedLabel")),
        !r.hasIssues ? el("span", { class: "badge ok" }, t("noIssues")) : null,
      ])
    )

    section.append(el("p", { class: "result-text" }, r.corrected))

    section.append(
      el("div", { class: "row wrap" }, [
        el(
          "button",
          {
            type: "button",
            class: state.speakingKey === "grammar:result" ? "active" : "",
            onClick: () =>
              void speakText("grammar:result", r.corrected, r.lang),
          },
          state.speakingKey === "grammar:result" ? t("speaking") : t("speak")
        ),
        el(
          "button",
          {
            type: "button",
            onClick: () => void copyText(r.corrected),
          },
          t("copyCorrected")
        ),
        el(
          "button",
          {
            type: "button",
            class: r.saved ? "active" : "",
            disabled: r.saved,
            onClick: async () => {
              try {
                const note = r.hasIssues ? `Original: ${r.original}` : ""
                await savePairToNotebook(
                  r.corrected,
                  "",
                  note,
                  r.lang,
                  "sentence"
                )
                r.saved = true
                render()
              } catch (err) {
                state.grammarError = err?.message || String(err)
                render()
              }
            },
          },
          r.saved ? t("saved") : t("saveCorrected")
        ),
      ])
    )

    if (r.issues.length > 0) {
      const list = el("div", { class: "list" })
      for (const issue of r.issues) {
        const diffChildren = []
        if (issue.original) {
          diffChildren.push(el("span", { class: "diff-del" }, issue.original))
        }
        if (issue.original && issue.suggestion) {
          diffChildren.push(document.createTextNode(" → "))
        }
        if (issue.suggestion) {
          diffChildren.push(el("span", { class: "diff-add" }, issue.suggestion))
        }
        list.append(
          el("div", { class: "list-item" }, [
            el("div", { class: "list-row" }, [
              el("div", { class: "entry-main" }, [
                diffChildren.length > 0
                  ? el("div", { class: "entry-text" }, diffChildren)
                  : null,
                issue.explanation
                  ? el("div", { class: "entry-sub" }, issue.explanation)
                  : null,
              ]),
              issue.category
                ? el("span", { class: "badge" }, issue.category)
                : null,
            ]),
          ])
        )
      }
      section.append(list)
    }

    root.append(section)
  }

  return root
}

function render() {
  const app = document.getElementById("app")
  if (!app) return
  app.replaceChildren()
  if (state.tab === "sentences") {
    app.append(renderCollectionTab("sentence"))
  } else if (state.tab === "grammar") {
    app.append(renderGrammarTab())
  } else {
    app.append(renderCollectionTab("word"))
  }
}

async function syncHeaderTabs() {
  await berth.ui.setHeaderTabs(
    [
      { id: "words", label: t("tabWords") },
      { id: "sentences", label: t("tabSentences") },
      { id: "grammar", label: t("tabGrammar") },
    ],
    state.tab
  )
}

async function switchTab(tabId) {
  if (tabId !== "words" && tabId !== "sentences" && tabId !== "grammar") {
    return
  }
  state.tab = tabId
  state.expandedId = null
  state.showAddForm = false
  state.speechError = ""
  await syncHeaderTabs()
  render()
  if (tabId === "words" || tabId === "sentences") {
    await loadNotebook()
  }
}

async function init() {
  await berth.ready
  state.locale = berth.ui.locale || "zh-CN"
  await loadSpeechSettings()
  await syncHeaderTabs()
  berth.ui.onHeaderTab((id) => {
    void switchTab(id)
  })
  window.addEventListener("focus", () => {
    void loadSpeechSettings()
    if (state.tab === "words" || state.tab === "sentences") {
      void loadNotebook()
    }
  })
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      void loadSpeechSettings()
      if (state.tab === "words" || state.tab === "sentences") {
        void loadNotebook()
      }
    }
  })
  // Agent 或别的设备改了收藏；正在输入时重画会丢掉光标，等输完再读
  let stale = false
  const reload = () => {
    stale = !!document.activeElement?.matches("input, textarea")
    if (!stale && state.tab !== "grammar") void loadNotebook()
  }
  berth.storage.onChange?.(reload)
  document.addEventListener("focusout", () => {
    if (stale) setTimeout(reload)
  })
  await loadNotebook()
}

void init()
