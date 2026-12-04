// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 「考试」侧栏：顶栏「试卷 | 做题」两页。试卷页列出项目 exam/ 下的卷；做题页听听力、填答题卡、交卷、问助教。
// 原卷 PDF 在阅读区打开，用笔直接在卷面上写（宿主自带的 PDF 手写）。后端在 api.js（scripts.run）。

const API = "ui/api.js"
const PAGES = [
  { id: "papers", label: "试卷" },
  { id: "work", label: "做题" },
]
const SPEEDS = [0.75, 1, 1.25]

/** 页面的全部状态。 */
const model = {
  /** @type {any} */ state: null,
  /** @type {any} */ paper: null,
  /** @type {string | null} */ error: null,
  page: "papers",
  submitting: false,
  transcript: false,
  /** @type {string | null} 已载入播放器的试卷 */ audioOf: null,
}

const app = /** @type {HTMLElement} */ (document.getElementById("app"))
const player = /** @type {HTMLElement} */ (document.getElementById("player"))
const audio = /** @type {HTMLAudioElement} */ (player.querySelector("audio"))
const bar = /** @type {HTMLElement} */ (document.getElementById("player-bar"))
const transcript = /** @type {HTMLElement} */ (
  document.getElementById("transcript")
)
/** @param {any} input */
const call = (input) => berth.scripts.run(API, input)
/** @type {Promise<void>} 当前卷听力的下载（重复调用等同一次） */
let audioLoad = Promise.resolve()
// 听力等用户碰播放器才下载：打开试卷时让阅读区的原卷 PDF 先用满带宽
player.addEventListener("pointerdown", () => void loadAudio())
player.addEventListener("focusin", () => void loadAudio())

await berth.ready
await berth.ui.setHeaderTabs(PAGES, model.page)
berth.ui.onHeaderTab((id) => {
  model.page = id
  render()
})
render()
await load()
// 宿主切走侧栏视图时 iframe 只隐藏不卸载：重新可见时重读（Agent 可能改过答题卡）。
new IntersectionObserver(([entry]) => {
  if (entry.isIntersecting) void load()
}).observe(document.documentElement)

async function load() {
  try {
    model.state = await call({ action: "state" })
    const current = model.state.current
    model.paper = current ? await call({ action: "paper", id: current }) : null
    model.error = null
  } catch (error) {
    model.error = String(error)
  }
  // 换了卷：上一卷的听力不留在播放器里
  if (model.audioOf && model.audioOf !== model.paper?.id) {
    model.audioOf = null
    URL.revokeObjectURL(audio.src)
    audio.removeAttribute("src")
    audio.load()
  }
  render()
}

/** 当前卷的听力载入播放器（只在换卷时读一次）。 */
function loadAudio() {
  const paper = model.paper
  if (paper?.audio && model.audioOf !== paper.id) {
    model.audioOf = paper.id
    audioLoad = fetchAudio(paper.id)
  }
  return audioLoad
}

/** @param {string} id */
async function fetchAudio(id) {
  try {
    const base64 = await call({ action: "audio", id })
    if (model.audioOf !== id) return
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    if (audio.src) URL.revokeObjectURL(audio.src)
    audio.src = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }))
  } catch (error) {
    if (model.audioOf === id) model.audioOf = null
    berth.ui.notify(`听力载入失败：${error}`, "error")
  }
}

/** @param {string} id */
async function openPaper(id) {
  try {
    const opened = await call({ action: "open", id })
    await berth.files.open(opened.pdf)
    model.page = "work"
    await berth.ui.setHeaderTabs(PAGES, model.page)
    await load()
  } catch (error) {
    berth.ui.notify(String(error), "error")
  }
}

/**
 * @param {number} number
 * @param {string} key
 */
async function choose(number, key) {
  const paper = model.paper
  const value = paper.answers[number] === key ? "" : key
  if (value) paper.answers[number] = value
  else delete paper.answers[number]
  render()
  try {
    await call({ action: "answer", id: paper.id, number, value })
  } catch (error) {
    berth.ui.notify(`保存失败：${error}`, "error")
    await load()
  }
}

async function submit() {
  model.submitting = true
  render()
  try {
    await call({ action: "submit", id: model.paper.id })
  } catch (error) {
    berth.ui.notify(String(error), "error")
  }
  model.submitting = false
  // 连试卷列表的状态一起重读
  await load()
}

function askTutor() {
  const paper = model.paper
  const dir = `exam/${paper.id}`
  const sheet = `${dir}/answers.md`
  const text = paper.submitted
    ? `我做完了「${paper.title}」，${paper.status}。答题卡和错题解析在 ${sheet}，题目与听力原文在 ${dir}/paper.json，卷面手写在 ${dir}/paper.pdf。请帮我分析错题：`
    : `我正在做「${paper.title}」，答题卡在 ${sheet}，题目在 ${dir}/paper.json，原卷在 ${dir}/paper.pdf。先别告诉我答案，`
  void berth.agent
    .attach({ label: paper.title, text, path: sheet })
    .catch((error) => berth.ui.notify(String(error), "error"))
}

/** @param {string} id 听力分段 */
async function playSegment(id) {
  const segment = model.paper?.audio?.segments.find(
    (/** @type {any} */ s) => s.id === id
  )
  if (!segment) return
  await loadAudio()
  if (!audio.src) return
  // 跳过段首指导语，从原文开始
  const first = segment.lines?.find(
    (/** @type {any} */ l) => l.kind !== "directions"
  )
  audio.currentTime = first?.start ?? segment.start
  // 下载久了点击手势失效，浏览器可能拒绝自动播放：再点一次即可
  audio.play().catch(() => {})
}

document.addEventListener("click", (event) => {
  const target = /** @type {HTMLElement | null} */ (event.target)
  const el = /** @type {HTMLElement | null} */ (target?.closest("[data-act]"))
  if (!el) return
  const { act, id, value } = el.dataset
  if (act === "reload") void load()
  else if (act === "open") void openPaper(String(id))
  else if (act === "choose") void choose(Number(id), String(value))
  else if (act === "submit") void submit()
  else if (act === "tutor") askTutor()
  else if (act === "pdf")
    void berth.files.open(`exam/${model.paper.id}/paper.pdf`)
  else if (act === "sheet")
    void berth.files.open(`exam/${model.paper.id}/answers.md`)
  else if (act === "segment") void playSegment(String(id))
  else if (act === "back")
    audio.currentTime = Math.max(0, audio.currentTime - 5)
  else if (act === "speed") {
    audio.playbackRate = Number(value)
    renderPlayer()
  } else if (act === "transcript") {
    model.transcript = !model.transcript
    renderPlayer()
  }
})

audio.addEventListener("timeupdate", () => {
  if (model.transcript) renderTranscript()
})

// ---- 渲染 ----

function render() {
  const { state } = model
  if (model.error) {
    app.innerHTML = `<p class="error">${esc(model.error)}</p><button data-act="reload">重试</button>`
  } else if (!state) {
    app.innerHTML = `<p class="muted">加载中…</p>`
  } else if (!state.project) {
    app.innerHTML = `<p class="muted">先打开一个项目</p>`
  } else if (model.page === "work") {
    app.innerHTML = model.paper
      ? workPage(model.paper)
      : `<p class="muted">未打开试卷</p>`
  } else {
    app.innerHTML = papersPage(state)
  }
  renderPlayer()
}

/** @param {any} state */
function papersPage(state) {
  if (!state.papers.length) {
    return `<p class="banner">exam/ 目录里还没有试卷（格式见 设置 → 工具 → 考试）</p>
      <button data-act="reload">刷新</button>`
  }
  return state.papers
    .map(
      (
        /** @type {any} */ p
      ) => `<div class="file-row ${p.id === state.current ? "current" : ""}" data-act="open" data-id="${esc(p.id)}">
        <span class="grow title">${esc(p.id)}</span>
        <span class="muted">${esc(p.status || (p.hasAudio ? "含听力" : ""))}</span>
      </div>`
    )
    .join("")
}

/** @param {any} paper */
function workPage(paper) {
  const sections = paper.sections
    .map((/** @type {any} */ s) => sectionCard(paper, s))
    .join("")
  return `<h2 class="title">${esc(paper.title)}</h2>
    <p class="muted">${esc(paper.status)}</p>
    <div class="row actions">
      <button data-act="pdf">原卷</button>
      <button data-act="sheet">答题卡</button>
      <button data-act="tutor">问助教</button>
      <span class="grow"></span>
      <button data-act="submit" ${model.submitting ? "disabled" : ""}>${paper.submitted ? "重新判分" : "交卷"}</button>
    </div>
    ${sections}`
}

/**
 * @param {any} paper
 * @param {any} section
 */
function sectionCard(paper, section) {
  const groups = section.groups
    .map((/** @type {any} */ g) => {
      const play =
        g.audioSegment && paper.audio
          ? `<button class="icon" data-act="segment" data-id="${esc(g.audioSegment)}" title="从这段开始播放">▶</button>`
          : ""
      const head =
        g.title || play
          ? `<div class="row group">${play}<span class="muted">${esc(g.title ?? "")}</span></div>`
          : ""
      return (
        head +
        g.questions
          .map((/** @type {any} */ q) => questionRow(paper, q))
          .join("")
      )
    })
    .join("")
  return `<h2>${esc(section.title)}</h2>${groups}`
}

/**
 * @param {any} paper
 * @param {any} q
 */
function questionRow(paper, q) {
  if (!q.options.length) {
    return `<p class="muted">${esc(q.label ?? String(q.number))}：答题卡作答</p>`
  }
  const mine = paper.answers[q.number]
  const key = paper.key?.[q.number]
  const options = q.options
    .map((/** @type {string} */ k) => {
      const cls = [
        mine === k ? "on" : "",
        key && k === key ? "right" : "",
        key && mine === k && k !== key ? "wrong" : "",
      ].join(" ")
      return `<button class="opt ${cls}" data-act="choose" data-id="${q.number}" data-value="${k}">${k}</button>`
    })
    .join("")
  return `<div class="row question"><span class="num">${q.number}</span><div class="options">${options}</div></div>`
}

function renderPlayer() {
  const paper = model.paper
  const show = model.page === "work" && !!paper?.audio
  player.hidden = !show
  if (!show) return
  const speeds = SPEEDS.map(
    (s) =>
      `<button data-act="speed" data-value="${s}" class="${audio.playbackRate === s ? "on" : ""}">${s}×</button>`
  ).join("")
  bar.innerHTML = `<button data-act="back" title="后退 5 秒">↺ 5s</button>${speeds}
    <span class="grow"></span>
    <button data-act="transcript" class="${model.transcript ? "on" : ""}">原文</button>`
  renderTranscript()
}

/** 当前分段的原文，高亮正在播的那句。 */
function renderTranscript() {
  const segments = model.paper?.audio?.segments ?? []
  if (!model.transcript) {
    transcript.innerHTML = ""
    return
  }
  const t = audio.currentTime
  const segment =
    segments.find((/** @type {any} */ s) => t >= s.start && t < s.end) ??
    segments[0]
  const html = (segment?.lines ?? [])
    .map(
      (/** @type {any} */ l) =>
        `<p class="${t >= l.start && t < l.end ? "now" : ""} ${l.kind ? "muted" : ""}">${l.speaker ? `<b>${l.speaker}:</b> ` : ""}${esc(l.text)}</p>`
    )
    .join("")
  if (transcript.dataset.html !== html) {
    transcript.dataset.html = html
    transcript.innerHTML = `<div class="muted">${esc(segment?.label ?? "")}</div>${html}`
    transcript.querySelector(".now")?.scrollIntoView({ block: "nearest" })
  }
}

/** @param {string} text */
function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}
