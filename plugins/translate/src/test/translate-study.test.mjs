import assert from "node:assert/strict"
import test from "node:test"

import grammar, {
  applyLanguageToolMatches,
  parseOpenAiGrammarPayload,
  resolveGrammarLang,
} from "../../scripts/grammar.js"
import notebook from "../../scripts/notebook.js"
import {
  detectStudyLang,
  inferEntryKind,
  resolveLearningPair,
} from "../../scripts/notebook-store.js"
import translate from "../../scripts/translate.js"
import speak, {
  buildGoogleTtsUrl,
  buildYoudaoTtsUrl,
  resolveSpeechLang,
} from "../../scripts/tts.js"

function createMockBerth({
  settings = {},
  legacyNotebook,
  oldBerth = false,
  fetchImpl,
  fetchFirstImpl,
} = {}) {
  const store = new Map()
  const entries = new Map()
  if (legacyNotebook) store.set("notebook", legacyNotebook)
  if (Object.keys(settings).length > 0) {
    store.set("settings", settings)
  }
  return {
    storage: {
      async get(key) {
        return store.get(key)
      },
      async set(key, value) {
        store.set(key, value)
      },
      async remove(key) {
        store.delete(key)
      },
      ...(oldBerth
        ? {}
        : {
            async entries() {
              return [...entries].map(([id, value]) => ({ id, value }))
            },
            async putEntry(_collection, id, value) {
              entries.set(id, structuredClone(value))
            },
            async removeEntry(_collection, id) {
              entries.delete(id)
            },
          }),
    },
    http: {
      async fetch(url, options) {
        if (!fetchImpl) throw new Error(`Unexpected fetch: ${url}`)
        return await fetchImpl(url, options)
      },
      async fetchFirst(requests) {
        if (!fetchFirstImpl) throw new Error("Unexpected fetchFirst")
        return await fetchFirstImpl(requests)
      },
    },
  }
}

test("inferEntryKind distinguishes words/phrases from sentences across languages", () => {
  assert.equal(inferEntryKind("serendipity"), "word")
  assert.equal(inferEntryKind("take it for granted"), "word")
  assert.equal(inferEntryKind("He goes to school every day."), "sentence")
  assert.equal(
    inferEntryKind("This is a longer English clause without punctuation"),
    "sentence"
  )
  // 日语无空格分词：短词归 word，长句或含句号归 sentence
  assert.equal(inferEntryKind("ありがとう", "ja"), "word")
  assert.equal(inferEntryKind("今日はいい天気ですね。", "ja"), "sentence")
})

test("detectStudyLang and resolveLearningPair handle Japanese, Korean and English", () => {
  assert.equal(detectStudyLang("今日はとても楽しいです"), "ja")
  assert.equal(detectStudyLang("안녕하세요"), "ko")
  assert.equal(detectStudyLang("resilient"), "en")

  assert.deepEqual(resolveLearningPair("你好世界", "Hello world"), {
    text: "Hello world",
    translation: "你好世界",
    lang: "en",
  })
  assert.deepEqual(resolveLearningPair("谢谢", "ありがとう"), {
    text: "ありがとう",
    translation: "谢谢",
    lang: "ja",
  })
  assert.deepEqual(resolveLearningPair("ありがとう", "谢谢"), {
    text: "ありがとう",
    translation: "谢谢",
    lang: "ja",
  })
})

test("translate auto-detects Japanese text to Chinese instead of English", async () => {
  let capturedBody = null
  globalThis.berth = createMockBerth({
    fetchFirstImpl: async (requests) => {
      capturedBody = JSON.parse(requests[0].body)
      return {
        index: 0,
        status: 200,
        headers: {},
        text: JSON.stringify({ auto_translation: ["早上好"] }),
      }
    },
  })

  const res = await translate({ text: "おはようございます", locale: "zh-CN" })
  assert.equal(res.targetLang, "zh-CN")
  assert.equal(capturedBody.target.lang, "zh")
  const saveAction = res.actions.find((a) => a.id === "save")
  const speakAction = res.actions.find((a) => a.id === "speak")
  assert.equal(saveAction.input.lang, "ja")
  assert.equal(saveAction.input.text, "おはようございます")
  assert.equal(speakAction.icon, "volume")
  assert.equal(speakAction.repeatable, true)
  assert.equal(speakAction.input.text, "おはようございます")
  assert.equal(speakAction.input.lang, "ja")
})

test("resolveGrammarLang detects Japanese and routes LanguageTool to ja-JP", async () => {
  assert.equal(resolveGrammarLang("昨日、友達と映画を見ます。", "auto"), "ja")
  let capturedBody = ""
  globalThis.berth = createMockBerth({
    fetchImpl: async (_url, options) => {
      capturedBody = String(options.body || "")
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ matches: [] }),
      }
    },
  })

  const res = await grammar({ text: "今日はいい天気です。", locale: "zh-CN" })
  assert.equal(res.lang, "ja")
  assert.match(capturedBody, /language=ja-JP/)
})

test("notebook script supports save, dedupe, update, toggleMastered, remove", async () => {
  globalThis.berth = createMockBerth()

  const first = await notebook({
    action: "save",
    text: "resilient",
    translation: "有韧性的",
  })
  assert.equal(first.created, true)
  assert.equal(first.item.kind, "word")
  assert.equal(first.items.length, 1)

  // 大小写/空白不同也应去重并更新笔记
  const dup = await notebook({
    action: "save",
    text: "  Resilient ",
    translation: "有韧性的",
    note: "a resilient system",
  })
  assert.equal(dup.created, false)
  assert.equal(dup.items.length, 1)
  assert.equal(dup.item.note, "a resilient system")

  const toggled = await notebook({
    action: "toggleMastered",
    id: dup.item.id,
  })
  assert.equal(toggled.item.mastered, true)

  const removed = await notebook({
    action: "remove",
    id: dup.item.id,
  })
  assert.equal(removed.removed, true)
  assert.equal(removed.items.length, 0)
})

const legacyItem = (id, text, day, extra = {}) => ({
  id,
  text,
  lang: "en",
  kind: "word",
  translation: "",
  note: "",
  mastered: false,
  createdAt: `2026-01-0${day}T00:00:00.000Z`,
  updatedAt: `2026-01-0${day}T00:00:00.000Z`,
  ...extra,
})

test("the notebook stored as one value moves into separate entries once", async () => {
  const items = [legacyItem("b", "two", 2), legacyItem("a", "one", 1)]
  globalThis.berth = createMockBerth({ legacyNotebook: items })
  assert.deepEqual(
    (await notebook({ action: "list" })).items.map((item) => item.id),
    ["b", "a"]
  )
  assert.equal(await berth.storage.get("notebook"), undefined)
  assert.equal((await berth.storage.entries()).length, 2)

  // 改动只写那一条：别的设备刚同步进来的条目不会被盖掉。
  const { putEntry } = berth.storage
  const written = []
  berth.storage.putEntry = (collection, id, value) => {
    written.push(id)
    return putEntry(collection, id, value)
  }
  const { items: after } = await notebook({ action: "toggleMastered", id: "a" })
  assert.deepEqual(written, ["a"])
  assert.deepEqual(
    after.map((item) => [item.id, item.mastered]),
    [
      ["b", false],
      ["a", true],
    ]
  )
})

test("the same word saved on two devices becomes one entry", async () => {
  globalThis.berth = createMockBerth()
  await berth.storage.putEntry(
    "notebook",
    "a",
    legacyItem("a", "Word", 1, { note: "kept" })
  )
  await berth.storage.putEntry(
    "notebook",
    "b",
    legacyItem("b", "word", 2, { translation: "词" })
  )
  const { items } = await notebook({ action: "list" })
  assert.deepEqual(
    items.map((item) => [item.id, item.translation, item.note]),
    [["b", "词", "kept"]]
  )
  await notebook({ action: "remove", id: "b" })
  assert.deepEqual(await berth.storage.entries(), [])
})

test("older Berth without entries keeps the notebook as one value", async () => {
  globalThis.berth = createMockBerth({ oldBerth: true })
  const { item } = await notebook({ action: "save", text: "word" })
  await notebook({ action: "save", text: "other" })
  await notebook({ action: "toggleMastered", id: item.id })
  const stored = await berth.storage.get("notebook")
  assert.equal(stored.length, 2)
  assert.equal(stored.find((entry) => entry.id === item.id).mastered, true)
})

test("translate returns save footer action and reflects already-saved state", async () => {
  globalThis.berth = createMockBerth({
    fetchFirstImpl: async () => ({
      index: 0,
      status: 200,
      headers: {},
      text: JSON.stringify({ auto_translation: ["短暂的"] }),
    }),
  })

  const res1 = await translate({ text: "ephemeral", locale: "zh-CN" })
  assert.equal(res1.text, "短暂的")
  assert.equal(res1.actions?.length, 2)
  const speakAction1 = res1.actions.find((a) => a.id === "speak")
  const saveAction1 = res1.actions.find((a) => a.id === "save")
  assert.equal(speakAction1.script, "scripts/tts.js")
  assert.equal(speakAction1.repeatable, true)
  assert.equal(speakAction1.autoRun, false)
  assert.equal(saveAction1.done, false)
  assert.equal(saveAction1.script, "scripts/notebook.js")

  // 执行收藏脚本
  await notebook(saveAction1.input)

  // 再次翻译同一单词时，按钮初始态应为已收藏
  const res2 = await translate({ text: "Ephemeral", locale: "zh-CN" })
  const saveAction2 = res2.actions.find((a) => a.id === "save")
  assert.equal(saveAction2.done, true)
})

test("applyLanguageToolMatches applies non-overlapping replacements accurately", () => {
  const text = "He go to school yestarday."
  const { corrected, issues } = applyLanguageToolMatches(text, [
    {
      offset: 3,
      length: 2,
      message: "Verb agreement error",
      replacements: [{ value: "went" }],
      rule: { category: { name: "Grammar" } },
    },
    {
      offset: 16,
      length: 9,
      message: "Possible spelling mistake",
      replacements: [{ value: "yesterday" }],
      rule: { category: { name: "Possible Typo" } },
    },
  ])
  assert.equal(corrected, "He went to school yesterday.")
  assert.equal(issues.length, 2)
  assert.equal(issues[0].original, "go")
  assert.equal(issues[0].suggestion, "went")
})

test("parseOpenAiGrammarPayload unwraps fenced JSON blocks", () => {
  const payload = parseOpenAiGrammarPayload(
    '```json\n{"corrected":"She has been working here since 2020.","summary":"修正了时态","issues":[{"original":"is working","suggestion":"has been working","category":"Grammar","explanation":"since 引导过去时间点需用现在完成进行时"}]}\n```',
    "She is working here since 2020."
  )
  assert.equal(payload.corrected, "She has been working here since 2020.")
  assert.equal(payload.issues.length, 1)
  assert.equal(payload.issues[0].category, "Grammar")
})

test("grammar falls back to LanguageTool when OpenAI is not configured", async () => {
  let calledUrl = ""
  globalThis.berth = createMockBerth({
    fetchImpl: async (url) => {
      calledUrl = url
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          matches: [
            {
              offset: 2,
              length: 3,
              message: "Use 'have' instead of 'has'",
              replacements: [{ value: "have" }],
              rule: { category: { name: "Grammar" } },
            },
          ],
        }),
      }
    },
  })

  const res = await grammar({ text: "I has a dream.", locale: "zh-CN" })
  assert.equal(calledUrl, "https://api.languagetool.org/v2/check")
  assert.equal(res.engine, "languagetool")
  assert.equal(res.corrected, "I have a dream.")
  assert.equal(res.hasIssues, true)
  assert.equal(res.issues.length, 1)
})

test("grammar prefers OpenAI-compatible engine when configured", async () => {
  let calledUrl = ""
  globalThis.berth = createMockBerth({
    settings: {
      openaiApiKey: "sk-test",
      openaiModel: "gpt-4o-mini",
      openaiBaseUrl: "https://api.example.com/v1",
    },
    fetchImpl: async (url) => {
      calledUrl = url
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  corrected: "I have a dream.",
                  summary: "修正主谓一致错误",
                  issues: [
                    {
                      original: "has",
                      suggestion: "have",
                      category: "Grammar",
                      explanation: "第一人称单数 I 后应用 have",
                    },
                  ],
                }),
              },
            },
          ],
        }),
      }
    },
  })

  const res = await grammar({ text: "I has a dream.", locale: "zh-CN" })
  assert.equal(calledUrl, "https://api.example.com/v1/chat/completions")
  assert.equal(res.engine, "openaiCompatible")
  assert.equal(res.corrected, "I have a dream.")
  assert.equal(res.issues[0].explanation, "第一人称单数 I 后应用 have")
})

test("tts resolves language, accents, and online URLs accurately", () => {
  assert.deepEqual(resolveSpeechLang("resilient", "auto", "en-GB"), {
    code: "en",
    bcp47: "en-GB",
    accent: "en-GB",
  })
  assert.deepEqual(resolveSpeechLang("ありがとう", "auto", "en-US"), {
    code: "ja",
    bcp47: "ja-JP",
    accent: "en-US",
  })
  assert.deepEqual(resolveSpeechLang("hello", "ja-JP", "en-US"), {
    code: "ja",
    bcp47: "ja-JP",
    accent: "en-US",
  })
  assert.deepEqual(resolveSpeechLang("hello", "en-GB", "en-US"), {
    code: "en",
    bcp47: "en-GB",
    accent: "en-GB",
  })
  assert.match(
    buildYoudaoTtsUrl("hello", "en", "en-GB"),
    /dictvoice\?audio=hello&type=1$/
  )
  assert.match(
    buildYoudaoTtsUrl("hello", "en", "en-US"),
    /dictvoice\?audio=hello&type=2$/
  )
  assert.equal(buildYoudaoTtsUrl("Hallo", "de"), null)
  assert.match(
    buildGoogleTtsUrl("Hallo", "de"),
    /translate_tts\?ie=UTF-8&client=gtx&tl=de&q=Hallo$/
  )
})

test("tts respects configured ttsLang and ttsBrowserVoice", async () => {
  globalThis.berth = createMockBerth({
    settings: {
      ttsProvider: "browser",
      ttsLang: "ja-JP",
      ttsRate: "0.9",
      ttsBrowserVoice: "Kyoko",
    },
  })

  const res = await speak({ text: "hello", lang: "en" })
  assert.equal(res.mode, "browser")
  assert.equal(res.lang, "ja-JP")
  assert.equal(res.speak.lang, "ja-JP")
  assert.equal(res.speak.voice, "Kyoko")
  assert.equal(res.speak.rate, 0.9)
})

test("tts auto mode uses online audio and falls back to browser speech when offline", async () => {
  let calledOptions = null
  globalThis.berth = createMockBerth({
    settings: { ttsProvider: "auto", ttsAccent: "en-GB", ttsRate: "1.25" },
    fetchImpl: async (_url, options) => {
      calledOptions = options
      return {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
        text: "",
        base64: "SUQz",
      }
    },
  })

  const onlineRes = await speak({ text: "serendipity" })
  assert.equal(calledOptions.responseType, "base64")
  assert.equal(onlineRes.mode, "audio")
  assert.equal(onlineRes.provider, "youdao")
  assert.equal(onlineRes.audio.base64, "SUQz")
  assert.equal(onlineRes.rate, 1.25)

  // 在线引擎全部不可用时回退系统朗读
  globalThis.berth = createMockBerth({
    settings: { ttsProvider: "auto", ttsRate: "0.9" },
    fetchImpl: async () => {
      throw new Error("network down")
    },
  })

  const fallbackRes = await speak({ text: "おはようございます" })
  assert.equal(fallbackRes.mode, "browser")
  assert.equal(fallbackRes.fallback, true)
  assert.equal(fallbackRes.speak.lang, "ja-JP")
  assert.equal(fallbackRes.speak.rate, 0.9)
})

test("tts openai mode calls /audio/speech with base64 responseType", async () => {
  let capturedUrl = ""
  let capturedBody = null
  globalThis.berth = createMockBerth({
    settings: {
      ttsProvider: "openai",
      ttsRate: "1.15",
      ttsOpenaiModel: "gpt-4o-mini-tts",
      ttsOpenaiVoice: "coral",
      openaiApiKey: "sk-tts",
      openaiBaseUrl: "https://api.example.com/v1",
    },
    fetchImpl: async (url, options) => {
      capturedUrl = url
      capturedBody = JSON.parse(options.body)
      return {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
        text: "",
        base64: "QUJD",
      }
    },
  })

  const res = await speak({ text: "Hello world" })
  assert.equal(capturedUrl, "https://api.example.com/v1/audio/speech")
  assert.equal(capturedBody.model, "gpt-4o-mini-tts")
  assert.equal(capturedBody.voice, "coral")
  assert.equal(capturedBody.speed, 1.15)
  assert.equal(res.mode, "audio")
  assert.equal(res.rate, 1)
  assert.equal(res.audio.base64, "QUJD")
})
