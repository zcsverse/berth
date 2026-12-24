// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 翻译插件语音设置页（挂载于 设置 → 工具 → 翻译与语言学习 → 配置）。

const SPEECH_LANG_OPTIONS = {
  "zh-CN": [
    { value: "auto", label: "自动识别（按文本语言）" },
    { value: "en-US", label: "英语（美式 · en-US）" },
    { value: "en-GB", label: "英语（英式 · en-GB）" },
    { value: "ja-JP", label: "日语（ja-JP）" },
    { value: "ko-KR", label: "韩语（ko-KR）" },
    { value: "zh-CN", label: "中文（zh-CN）" },
    { value: "fr-FR", label: "法语（fr-FR）" },
    { value: "de-DE", label: "德语（de-DE）" },
    { value: "es-ES", label: "西班牙语（es-ES）" },
  ],
  en: [
    { value: "auto", label: "Auto detect (by text)" },
    { value: "en-US", label: "English (US · en-US)" },
    { value: "en-GB", label: "English (UK · en-GB)" },
    { value: "ja-JP", label: "Japanese (ja-JP)" },
    { value: "ko-KR", label: "Korean (ko-KR)" },
    { value: "zh-CN", label: "Chinese (zh-CN)" },
    { value: "fr-FR", label: "French (fr-FR)" },
    { value: "de-DE", label: "German (de-DE)" },
    { value: "es-ES", label: "Spanish (es-ES)" },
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

const TEXT = {
  "zh-CN": {
    engine: "语音引擎",
    engineAuto: "自动（在线语音优先）",
    engineYoudao: "有道发音",
    engineGoogle: "Google 语音",
    engineOpenai: "OpenAI 兼容语音",
    engineBrowser: "系统朗读（离线）",
    lang: "朗读语言",
    voice: "朗读声音",
    defaultVoice: "默认声音",
    noBrowserVoices: "当前系统未检测到本地语音包",
    accent: "英语默认口音",
    accentUS: "美式（US）",
    accentUK: "英式（UK）",
    rate: "朗读语速",
    autoPlay: "划词翻译后自动朗读",
    openaiModel: "OpenAI 语音模型",
    previewPlaceholder: "输入试听文本…",
    previewAction: "试听",
    stopAction: "停止",
  },
  en: {
    engine: "Voice engine",
    engineAuto: "Auto (online + fallback)",
    engineYoudao: "Youdao Voice",
    engineGoogle: "Google TTS",
    engineOpenai: "OpenAI-compatible TTS",
    engineBrowser: "System speech (offline)",
    lang: "Speech language",
    voice: "Voice",
    defaultVoice: "Default voice",
    noBrowserVoices: "No system speech voices detected",
    accent: "Default English accent",
    accentUS: "American (US)",
    accentUK: "British (UK)",
    rate: "Speech speed",
    autoPlay: "Auto-speak after translation",
    openaiModel: "OpenAI TTS model",
    previewPlaceholder: "Enter sample text…",
    previewAction: "Test voice",
    stopAction: "Stop",
  },
}

const state = {
  locale: "zh-CN",
  settings: {
    ttsProvider: "auto",
    ttsLang: "auto",
    ttsAccent: "en-US",
    ttsRate: "1.0",
    ttsAutoPlay: false,
    ttsBrowserVoice: "",
    ttsOpenaiModel: "tts-1",
    ttsOpenaiVoice: "nova",
  },
  browserVoices: /** @type {SpeechSynthesisVoice[]} */ ([]),
  previewText: SPEECH_SAMPLES.auto,
  previewCustom: false,
  playing: false,
  error: "",
}

function isZh() {
  return state.locale.toLowerCase().startsWith("zh")
}

function t(key) {
  const dict = isZh() ? TEXT["zh-CN"] : TEXT.en
  return dict[key] || TEXT.en[key] || key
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

let activeAudio = /** @type {HTMLAudioElement | null} */ (null)
let activeAudioUrl = /** @type {string | null} */ (null)
let playGen = 0

function stopPreview(shouldRender = false) {
  playGen += 1
  if (activeAudio) {
    try {
      activeAudio.pause()
      activeAudio.src = ""
    } catch {
      // 忽略
    }
    activeAudio = null
  }
  if (activeAudioUrl) {
    try {
      URL.revokeObjectURL(activeAudioUrl)
    } catch {
      // 忽略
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
      // 忽略
    }
  }
  const changed = state.playing
  state.playing = false
  if (shouldRender && changed) render()
}

function base64ToBlobUrl(base64, mimeType) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }))
}

async function playPreview() {
  const text = state.previewText.trim()
  if (!text) return
  if (state.playing) {
    stopPreview(true)
    return
  }
  stopPreview(false)
  const gen = playGen
  state.playing = true
  state.error = ""
  render()

  try {
    const res = await berth.scripts.run("scripts/tts.js", { text })
    if (gen !== playGen) return
    if (res?.audio?.base64) {
      const url = base64ToBlobUrl(
        res.audio.base64,
        res.audio.mimeType || "audio/mpeg"
      )
      const audio = new Audio(url)
      const rate = Number(res.rate ?? state.settings.ttsRate)
      audio.playbackRate = Number.isFinite(rate)
        ? Math.min(2, Math.max(0.5, rate))
        : 1
      activeAudio = audio
      activeAudioUrl = url
      await new Promise((resolve, reject) => {
        audio.onended = () => resolve()
        audio.onerror = () => reject(new Error("Audio playback failed"))
        void audio.play().catch((err) => {
          if (gen !== playGen) resolve()
          else reject(err)
        })
      })
    } else if (res?.speak?.text) {
      if (
        !("speechSynthesis" in window) ||
        typeof SpeechSynthesisUtterance === "undefined"
      ) {
        throw new Error(t("noBrowserVoices"))
      }
      const utterance = new SpeechSynthesisUtterance(res.speak.text)
      if (res.speak.lang) utterance.lang = res.speak.lang
      const rate = Number(res.speak.rate ?? state.settings.ttsRate)
      utterance.rate = Number.isFinite(rate)
        ? Math.min(2, Math.max(0.5, rate))
        : 1
      const voices = window.speechSynthesis.getVoices?.() || state.browserVoices
      const preferred = String(
        res.speak.voice || state.settings.ttsBrowserVoice || ""
      ).trim()
      if (voices.length > 0) {
        let matched = preferred
          ? voices.find((v) => v.name === preferred || v.voiceURI === preferred)
          : undefined
        if (!matched && utterance.lang) {
          const lower = utterance.lang.toLowerCase()
          const base = lower.split("-")[0]
          matched =
            voices.find((v) => v.lang.toLowerCase() === lower) ||
            voices.find((v) => v.lang.toLowerCase().startsWith(base))
        }
        if (matched) utterance.voice = matched
      }
      await new Promise((resolve, reject) => {
        utterance.onend = () => resolve()
        utterance.onerror = (ev) => {
          if (
            gen !== playGen ||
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
  } catch (err) {
    if (gen === playGen) {
      state.error = err?.message || String(err)
    }
  } finally {
    if (gen === playGen) {
      stopPreview(false)
      render()
    }
  }
}

async function loadSettings() {
  const stored = (await berth.storage.get("settings")) || {}
  const ttsLang = String(stored.ttsLang || "auto")
  state.settings = {
    ttsProvider: String(stored.ttsProvider || "auto"),
    ttsLang,
    ttsAccent: String(stored.ttsAccent || "en-US"),
    ttsRate: String(stored.ttsRate || "1.0"),
    ttsAutoPlay: Boolean(stored.ttsAutoPlay),
    ttsBrowserVoice: String(stored.ttsBrowserVoice || ""),
    ttsOpenaiModel: String(stored.ttsOpenaiModel || "tts-1"),
    ttsOpenaiVoice: String(stored.ttsOpenaiVoice || "nova"),
  }
  if (!state.previewCustom) {
    state.previewText = SPEECH_SAMPLES[ttsLang] || SPEECH_SAMPLES.auto
  }
}

async function updateSetting(patch) {
  state.settings = { ...state.settings, ...patch }
  if (patch.ttsLang !== undefined && !state.previewCustom) {
    state.previewText = SPEECH_SAMPLES[patch.ttsLang] || SPEECH_SAMPLES.auto
  }
  state.error = ""
  render()
  try {
    const prev = (await berth.storage.get("settings")) || {}
    await berth.storage.set("settings", { ...prev, ...patch })
  } catch (err) {
    state.error = err?.message || String(err)
    render()
  }
}

function getBrowserVoiceOptions(selectedLang) {
  const langLower = String(selectedLang || "auto").toLowerCase()
  const langBase = langLower.split("-")[0]
  const sorted = state.browserVoices.slice().sort((a, b) => {
    const aMatch =
      langLower !== "auto" &&
      (a.lang.toLowerCase() === langLower ||
        a.lang.toLowerCase().startsWith(langBase))
    const bMatch =
      langLower !== "auto" &&
      (b.lang.toLowerCase() === langLower ||
        b.lang.toLowerCase().startsWith(langBase))
    if (aMatch !== bMatch) return aMatch ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return [
    { value: "", label: t("defaultVoice") },
    ...sorted.map((v) => ({
      value: v.name,
      label: `[${v.lang}] ${v.name}`,
    })),
  ]
}

function render() {
  const app = document.getElementById("app")
  if (!app) return
  app.replaceChildren()

  const s = state.settings
  const root = el("div", { class: "col" })

  const engineOptions = [
    { value: "auto", label: t("engineAuto") },
    { value: "youdao", label: t("engineYoudao") },
    { value: "google", label: t("engineGoogle") },
    { value: "openai", label: t("engineOpenai") },
    { value: "browser", label: t("engineBrowser") },
  ]

  const langOptions = isZh()
    ? SPEECH_LANG_OPTIONS["zh-CN"]
    : SPEECH_LANG_OPTIONS.en

  const accentOptions = [
    { value: "en-US", label: t("accentUS") },
    { value: "en-GB", label: t("accentUK") },
  ]

  const rateOptions = SPEECH_RATES.map((v) => ({ value: v, label: `${v}x` }))

  root.append(
    el("div", { class: "setting-row" }, [
      el("span", { class: "setting-label" }, t("engine")),
      selectEl(engineOptions, s.ttsProvider, (val) => {
        void updateSetting({ ttsProvider: val })
      }),
    ]),
    el("div", { class: "setting-row" }, [
      el("span", { class: "setting-label" }, t("lang")),
      selectEl(langOptions, s.ttsLang, (val) => {
        void updateSetting({ ttsLang: val })
      }),
    ])
  )

  if (s.ttsProvider === "openai") {
    const voiceOptions = OPENAI_VOICES.map((v) => ({ value: v, label: v }))
    root.append(
      el("div", { class: "setting-row" }, [
        el("span", { class: "setting-label" }, t("voice")),
        selectEl(voiceOptions, s.ttsOpenaiVoice, (val) => {
          void updateSetting({ ttsOpenaiVoice: val })
        }),
      ]),
      el("div", { class: "setting-row" }, [
        el("span", { class: "setting-label" }, t("openaiModel")),
        el("input", {
          type: "text",
          value: s.ttsOpenaiModel,
          placeholder: "tts-1",
          onChange: (e) => {
            void updateSetting({
              ttsOpenaiModel: e.target.value.trim() || "tts-1",
            })
          },
        }),
      ])
    )
  } else if (s.ttsProvider === "browser") {
    const voiceOptions = getBrowserVoiceOptions(s.ttsLang)
    root.append(
      el("div", { class: "setting-row" }, [
        el("span", { class: "setting-label" }, t("voice")),
        state.browserVoices.length > 0
          ? selectEl(voiceOptions, s.ttsBrowserVoice, (val) => {
              void updateSetting({ ttsBrowserVoice: val })
            })
          : el("span", { class: "muted small" }, t("noBrowserVoices")),
      ])
    )
  } else if (s.ttsLang === "auto") {
    root.append(
      el("div", { class: "setting-row" }, [
        el("span", { class: "setting-label" }, t("accent")),
        selectEl(accentOptions, s.ttsAccent, (val) => {
          void updateSetting({ ttsAccent: val })
        }),
      ])
    )
  }

  root.append(
    el("div", { class: "setting-row" }, [
      el("span", { class: "setting-label" }, t("rate")),
      selectEl(rateOptions, s.ttsRate, (val) => {
        void updateSetting({ ttsRate: val })
      }),
    ]),
    el("div", { class: "setting-row" }, [
      el("span", { class: "setting-label" }, t("autoPlay")),
      el("input", {
        type: "checkbox",
        checked: s.ttsAutoPlay,
        onChange: (e) => {
          void updateSetting({ ttsAutoPlay: Boolean(e.target.checked) })
        },
      }),
    ]),
    el("div", { class: "section" }, [
      el("div", { class: "row" }, [
        el("input", {
          type: "text",
          class: "grow",
          placeholder: t("previewPlaceholder"),
          value: state.previewText,
          onInput: (e) => {
            state.previewText = e.target.value
            state.previewCustom = true
          },
          onKeydown: (e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              void playPreview()
            }
          },
        }),
        el(
          "button",
          {
            type: "button",
            class: state.playing ? "active" : "primary",
            disabled: !state.previewText.trim(),
            onClick: () => void playPreview(),
          },
          state.playing ? t("stopAction") : t("previewAction")
        ),
      ]),
      state.error ? el("div", { class: "error" }, state.error) : null,
    ])
  )

  app.append(root)
}

async function init() {
  await berth.ready
  state.locale = berth.ui.locale || "zh-CN"
  refreshBrowserVoices()
  if (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.speechSynthesis?.addEventListener === "function"
  ) {
    window.speechSynthesis.addEventListener("voiceschanged", () => {
      refreshBrowserVoices()
      render()
    })
  }
  await loadSettings()
  render()
}

void init()
