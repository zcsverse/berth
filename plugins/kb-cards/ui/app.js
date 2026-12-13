// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 「知识卡片」侧栏页面：顶栏「翻牌 | 卡片 | 会话」三页。
// 后端脚本在 ui/api.js（经 berth.scripts.run 调用 kb.py）。

const API = "ui/api.js"
const SESSION_PAGE_SIZE = 30

const PAGES = [
  { id: "review", label: "翻牌" },
  { id: "cards", label: "卡片" },
  { id: "sessions", label: "会话" },
]

/**
 * @typedef {{
 *   question: string,
 *   answer: string,
 *   followups: string[],
 *   resolvedFollowup: string | null,
 *   appended: boolean,
 *   appending: boolean,
 *   savedAsNew: boolean,
 *   savingNew: boolean
 * }} QaTurn
 */
/** @typedef {{ turns: QaTurn[], asking: boolean, draft: string }} CardQaState */
/** @typedef {{ question: string, answer: string, followups: string[] }} CandidateQaTurn */
/** @typedef {{ turns: CandidateQaTurn[], asking: boolean, draft: string }} CandidateQaState */

/** 页面状态 */
const model = {
  /** @type {any} */ state: null,
  /** @type {string | null} */ error: null,
  page: "review",
  flipped: false,
  grading: false,
  /** @type {Record<string, CardQaState>} */ qaByCard: {},
  /** @type {"project" | "all"} */ cardsScope: "project",
  cardsScopeInitialized: false,
  cardsQuery: "",
  /** @type {string | null} */ expandedCardId: null,
  /** @type {string | null} */ confirmDeleteId: null,
  trashOpen: false,
  /** @type {Record<string, boolean>} 回收站条目恢复中状态 */ restoring: {},
  /** @type {Record<string, string>} 会话 id → "running" 或错误信息 */ extracts:
    {},
  /** @type {Record<string, boolean>} 待选要点展开详情态 */ expandedCandidates:
    {},
  /** @type {Record<string, boolean>} 待选要点原地追问展开态 */ openCandidateAsk:
    {},
  /** @type {Record<string, CandidateQaState>} 待选要点追问上下文 */ candidateQa:
    {},
  /** @type {Record<string, boolean>} 待选要点操作进行中 */ candidateBusy: {},
  sessionLimit: SESSION_PAGE_SIZE,
}

const app = /** @type {HTMLElement} */ (document.getElementById("app"))
/**
 * @param {any} input
 * @returns {Promise<any>}
 */
const call = (input) => berth.scripts.run(API, input)

await berth.ready
await berth.ui.setHeaderTabs(PAGES, model.page)
berth.ui.onHeaderTab((id) => {
  model.page = id
  model.confirmDeleteId = null
  render()
})
render()
await load()

// 宿主切走侧栏视图时 iframe 仅隐藏不卸载：重新可见时同步最新数据。
new IntersectionObserver(([entry]) => {
  if (entry.isIntersecting && !hasActiveWork()) {
    void load()
  }
}).observe(document.documentElement)

function hasActiveWork() {
  if (model.grading) return true
  if (Object.values(model.extracts).some((v) => v === "running")) return true
  if (Object.values(model.qaByCard).some((q) => q.asking)) return true
  if (Object.values(model.candidateQa).some((q) => q.asking)) return true
  if (Object.values(model.candidateBusy).some(Boolean)) return true
  if (Object.values(model.restoring).some(Boolean)) return true
  return false
}

async function load() {
  try {
    const next = await call({ action: "state", limit: model.sessionLimit })
    const prevDueId = model.state?.due?.[0]?.id ?? null
    model.state = next
    model.error = null
    if (!model.cardsScopeInitialized) {
      model.cardsScope = next.project ? "project" : "all"
      model.cardsScopeInitialized = true
    }
    const nextDueId = next.due?.[0]?.id ?? null
    if (prevDueId !== nextDueId) {
      model.flipped = false
    }
  } catch (error) {
    model.error = String(error)
  }
  render()
}

let saveConfigTimer = 0
function saveConfigDebounced() {
  window.clearTimeout(saveConfigTimer)
  saveConfigTimer = window.setTimeout(() => {
    if (!model.state?.config) return
    call({ action: "saveConfig", config: model.state.config }).catch((error) =>
      berth.ui.notify(String(error), "error")
    )
  }, 300)
}

/**
 * 写操作触发确定性脱敏时向用户发出提示。
 * @param {unknown} redacted
 */
function notifyRedacted(redacted) {
  if (!Array.isArray(redacted) || !redacted.length) return
  const items = redacted.map((item) => String(item).trim()).filter(Boolean)
  if (!items.length) return
  void berth.ui.notify(`已自动脱敏：${items.join("、")}`, "info")
}

/** @param {string} cardId */
function ensureQa(cardId) {
  if (!model.qaByCard[cardId]) {
    model.qaByCard[cardId] = { turns: [], asking: false, draft: "" }
  }
  return model.qaByCard[cardId]
}

/** @param {string} candidateId */
function ensureCandidateQa(candidateId) {
  if (!model.candidateQa[candidateId]) {
    model.candidateQa[candidateId] = { turns: [], asking: false, draft: "" }
  }
  return model.candidateQa[candidateId]
}

/** @param {string} cardId */
function findCard(cardId) {
  if (!model.state) return null
  return (
    (model.state.due ?? []).find((/** @type {any} */ c) => c.id === cardId) ??
    (model.state.cards ?? []).find((/** @type {any} */ c) => c.id === cardId) ??
    null
  )
}

/**
 * 同步更新本地 due / cards 中的单张卡片。
 * @param {any} updatedCard
 */
function patchCardLocal(updatedCard) {
  if (!model.state || !updatedCard?.id) return
  const patchList = (/** @type {any[]} */ list) =>
    list.map((c) => (c.id === updatedCard.id ? { ...c, ...updatedCard } : c))
  model.state.due = patchList(model.state.due ?? [])
  model.state.cards = patchList(model.state.cards ?? [])
}

/**
 * 将新卡合并到本地 cards 列表（不打断当前翻牌卡片）。
 * @param {any} newCard
 */
function prependCardLocal(newCard) {
  if (!model.state || !newCard?.id) return
  const existing = (model.state.cards ?? []).some(
    (/** @type {any} */ c) => c.id === newCard.id
  )
  if (existing) {
    patchCardLocal(newCard)
  } else {
    model.state.cards = [newCard, ...(model.state.cards ?? [])]
  }
}

/**
 * @param {string} cardId
 * @param {"again" | "hard" | "good"} quality
 */
async function gradeCard(cardId, quality) {
  if (model.grading) return
  model.grading = true
  render()
  try {
    const res = await call({ action: "grade", id: cardId, quality })
    if (model.state) {
      model.state.due = model.state.due.filter(
        (/** @type {any} */ c) => c.id !== cardId
      )
      if (res?.card) patchCardLocal(res.card)
    }
    delete model.qaByCard[cardId]
    model.flipped = false
    model.grading = false
    render()
    void load()
  } catch (error) {
    model.grading = false
    render()
    berth.ui.notify(String(error), "error")
  }
}

/**
 * 原地追问正式卡片：调用 kb.py ask（不碰终端）。
 * @param {string} cardId
 * @param {string} question
 * @param {string | null} resolvedFollowup
 */
async function askCard(cardId, question, resolvedFollowup) {
  const q = question.trim()
  if (!q) return
  const qa = ensureQa(cardId)
  if (qa.asking) return

  const history = []
  for (const turn of qa.turns) {
    history.push({ role: "user", content: turn.question })
    history.push({ role: "assistant", content: turn.answer })
  }

  qa.asking = true
  qa.draft = ""
  render()

  try {
    const res = await call({ action: "ask", id: cardId, question: q, history })
    qa.turns.push({
      question: String(res?.question || q),
      answer: String(res?.answer || ""),
      followups: Array.isArray(res?.followups) ? res.followups : [],
      resolvedFollowup: resolvedFollowup || null,
      appended: false,
      appending: false,
      savedAsNew: false,
      savingNew: false,
    })
  } catch (error) {
    berth.ui.notify(String(error), "error")
  } finally {
    qa.asking = false
    render()
  }
}

/**
 * 将某条追问补进原卡片正文。
 * @param {string} cardId
 * @param {number} turnIndex
 */
async function appendQaToCard(cardId, turnIndex) {
  const qa = ensureQa(cardId)
  const turn = qa.turns[turnIndex]
  if (!turn || turn.appended || turn.appending) return

  turn.appending = true
  render()
  try {
    const res = await call({
      action: "append",
      id: cardId,
      question: turn.question,
      answer: turn.answer,
      resolvedFollowup: turn.resolvedFollowup,
    })
    turn.appended = true
    notifyRedacted(res?.redacted)
    if (res?.card) {
      patchCardLocal(res.card)
    }
  } catch (error) {
    berth.ui.notify(String(error), "error")
  } finally {
    turn.appending = false
    render()
  }
}

/**
 * 将某条追问独立另存为新卡片，并关联原卡片。
 * @param {string} cardId
 * @param {number} turnIndex
 */
async function saveQaAsNewCard(cardId, turnIndex) {
  const qa = ensureQa(cardId)
  const turn = qa.turns[turnIndex]
  if (!turn || turn.savedAsNew || turn.savingNew) return
  const card = findCard(cardId)

  turn.savingNew = true
  render()
  try {
    const question = turn.question.trim()
    const payload = {
      title: truncateChars(question, 24),
      question,
      tldr: extractFirstSentence(turn.answer, 60),
      body: turn.answer,
      project: card?.project ? String(card.project) : "",
      tags: Array.isArray(card?.tags) ? card.tags : [],
      followups: Array.isArray(turn.followups) ? turn.followups : [],
      related_to: card?.id ? [card.id] : [cardId],
    }
    const res = await call({ action: "saveNew", card: payload })
    turn.savedAsNew = true
    notifyRedacted(res?.redacted)
    if (res?.card) {
      prependCardLocal(res.card)
    }
  } catch (error) {
    berth.ui.notify(String(error), "error")
  } finally {
    turn.savingNew = false
    render()
  }
}

/** @param {string} cardId */
async function deleteCard(cardId) {
  try {
    const res = await call({ action: "delete", id: cardId })
    if (model.state) {
      model.state.cards = (model.state.cards ?? []).filter(
        (/** @type {any} */ c) => c.id !== cardId
      )
      model.state.due = (model.state.due ?? []).filter(
        (/** @type {any} */ c) => c.id !== cardId
      )
      if (res?.deleted && res?.trash_name) {
        model.state.trash = [
          {
            id: res.id || cardId,
            trash_name: res.trash_name,
            trashed_at: "",
            path: res.trashed_path || "",
          },
          ...(model.state.trash ?? []),
        ]
      }
    }
    delete model.qaByCard[cardId]
    if (model.expandedCardId === cardId) model.expandedCardId = null
    model.confirmDeleteId = null
    render()
    void load()
  } catch (error) {
    berth.ui.notify(String(error), "error")
  }
}

/**
 * 从回收站恢复卡片。
 * @param {string} target
 */
async function restoreCard(target) {
  if (!target || model.restoring[target]) return
  model.restoring[target] = true
  render()
  try {
    const res = await call({ action: "restore", target })
    if (model.state) {
      model.state.trash = (model.state.trash ?? []).filter(
        (/** @type {any} */ item) =>
          item.trash_name !== target && item.id !== target
      )
      if (res?.card) {
        prependCardLocal(res.card)
      }
    }
    delete model.restoring[target]
    render()
    void load()
  } catch (error) {
    delete model.restoring[target]
    render()
    berth.ui.notify(String(error), "error")
  }
}

/** @param {{ id: string, agent: string }} session */
async function extractSession(session) {
  if (model.extracts[session.id] === "running") return
  model.extracts[session.id] = "running"
  render()
  try {
    const res = await call({
      action: "extract",
      sessionId: session.id,
      agent: session.agent,
    })
    notifyRedacted(res?.redacted)
    delete model.extracts[session.id]
    await load()
  } catch (error) {
    const msg = String(error)
    model.extracts[session.id] = msg
    render()
    berth.ui.notify(msg, "error")
  }
}

/**
 * 收下待选要点为新卡，或合并到已有卡片。
 * @param {string} candidateId
 * @param {string | null} mergeInto
 */
async function acceptCandidate(candidateId, mergeInto) {
  if (!candidateId || model.candidateBusy[candidateId]) return
  model.candidateBusy[candidateId] = true
  render()
  try {
    const res = await call({
      action: "accept",
      candidateId,
      mergeInto: mergeInto || null,
    })
    notifyRedacted(res?.redacted)
    cleanupCandidateLocal(candidateId)
    delete model.candidateBusy[candidateId]
    await load()
  } catch (error) {
    delete model.candidateBusy[candidateId]
    render()
    berth.ui.notify(String(error), "error")
  }
}

/**
 * 略过待选要点。
 * @param {string} candidateId
 */
async function dismissCandidate(candidateId) {
  if (!candidateId || model.candidateBusy[candidateId]) return
  model.candidateBusy[candidateId] = true
  render()
  try {
    await call({ action: "dismiss", candidateId })
    cleanupCandidateLocal(candidateId)
    delete model.candidateBusy[candidateId]
    await load()
  } catch (error) {
    delete model.candidateBusy[candidateId]
    render()
    berth.ui.notify(String(error), "error")
  }
}

/** @param {string} candidateId */
function cleanupCandidateLocal(candidateId) {
  delete model.expandedCandidates[candidateId]
  delete model.openCandidateAsk[candidateId]
  delete model.candidateQa[candidateId]
  if (model.state?.staging?.candidates) {
    model.state.staging.candidates = model.state.staging.candidates.filter(
      (/** @type {any} */ c) => c.id !== candidateId
    )
  }
}

/**
 * 在收下前针对待选要点原地追问。
 * @param {string} candidateId
 * @param {string} question
 */
async function askCandidate(candidateId, question) {
  const q = question.trim()
  if (!q) return
  const qa = ensureCandidateQa(candidateId)
  if (qa.asking) return

  const history = []
  for (const turn of qa.turns) {
    history.push({ role: "user", content: turn.question })
    history.push({ role: "assistant", content: turn.answer })
  }

  model.openCandidateAsk[candidateId] = true
  qa.asking = true
  qa.draft = ""
  render()

  try {
    const res = await call({
      action: "askCandidate",
      candidateId,
      question: q,
      history,
    })
    qa.turns.push({
      question: String(res?.question || q),
      answer: String(res?.answer || ""),
      followups: Array.isArray(res?.followups) ? res.followups : [],
    })
  } catch (error) {
    berth.ui.notify(String(error), "error")
  } finally {
    qa.asking = false
    render()
  }
}

// ---- 渲染 ----

function render() {
  const { state } = model
  if (model.error) {
    app.innerHTML = `<div class="error">${esc(model.error)}</div><div class="toolbar" style="margin-top:8px"><button data-act="reload">重试</button></div>`
    return
  }
  if (!state) {
    app.innerHTML = ""
    return
  }
  if (model.page === "review") {
    app.innerHTML = renderReviewPage(state)
  } else if (model.page === "cards") {
    app.innerHTML = renderCardsPage(state)
  } else {
    app.innerHTML = renderSessionsPage(state)
  }
}

/**
 * 翻牌页：聚焦当前 1 张到期卡片 + 原地追问。
 * @param {any} state
 */
function renderReviewPage(state) {
  const due = state.due ?? []
  const countText = due.length > 0 ? `1 / ${due.length}` : "0"
  const topBar = `<div class="toolbar"><span class="counter">${countText}</span><span class="spacer"></span><button class="ghost" data-act="reload">刷新</button></div>`
  if (!due.length) {
    return topBar
  }

  const card = due[0]
  const frontText = card.question || card.title
  const titleSub =
    card.question && card.title && card.question !== card.title
      ? `<div class="flashcard-title-sub">${esc(card.title)}</div>`
      : ""

  const backHtml = model.flipped
    ? `<div class="flashcard-back">
        ${card.tldr ? `<div class="tldr">${esc(card.tldr)}</div>` : ""}
        ${card.body ? `<div class="md">${renderMarkdown(card.body)}</div>` : ""}
        ${renderCodeBadges(card.code)}
        ${renderFollowupChips(card.id, card.followups)}
        <div class="grade-bar">
          <button data-act="grade" data-id="${esc(card.id)}" data-quality="again" ${model.grading ? "disabled" : ""}>没记住</button>
          <button data-act="grade" data-id="${esc(card.id)}" data-quality="hard" ${model.grading ? "disabled" : ""}>模糊</button>
          <button class="primary" data-act="grade" data-id="${esc(card.id)}" data-quality="good" ${model.grading ? "disabled" : ""}>懂了</button>
        </div>
        ${renderAskBox(card.id)}
      </div>`
    : `<div class="flip-bar"><button data-act="flip">翻面</button></div>`

  return `${topBar}
    <div class="flashcard">
      <div class="flashcard-front" data-act="flip">
        ${renderMetaBadges(card)}
        <div class="flashcard-question">${esc(frontText)}</div>
        ${titleSub}
      </div>
      ${backHtml}
    </div>`
}

/**
 * 卡片页：紧凑行列表 + 项目/全部切换 + 搜索 + 展开详情与原地追问 + 回收站恢复。
 * @param {any} state
 */
function renderCardsPage(state) {
  const hasProject = Boolean(state.project)
  const filtered = filterCards(state)
  const trash = Array.isArray(state.trash) ? state.trash : []
  return `<div class="toolbar">
      ${
        hasProject
          ? `<div class="seg">
              <button class="${model.cardsScope === "project" ? "active" : ""}" data-act="scope" data-scope="project">当前项目</button>
              <button class="${model.cardsScope === "all" ? "active" : ""}" data-act="scope" data-scope="all">全部</button>
            </div>`
          : ""
      }
      <input type="text" class="grow" data-filter="cardsQuery" placeholder="搜索" value="${esc(model.cardsQuery)}" />
      <span class="counter" id="cards-count">${filtered.length}</span>
    </div>
    <div id="cards-list">${renderCardsList(filtered)}</div>
    ${renderTrashSection(trash)}`
}

/** @param {any[]} cards */
function renderCardsList(cards) {
  if (!cards.length) return ""
  return cards
    .map((c) => {
      const expanded = model.expandedCardId === c.id
      const meta = [
        c.project || "",
        ...(Array.isArray(c.tags) ? c.tags.slice(0, 3) : []),
        c.due_at || "",
      ]
        .filter(Boolean)
        .join(" · ")
      return `<div class="list-row ${expanded ? "expanded" : ""}">
          <div class="row" data-act="toggle-card" data-id="${esc(c.id)}">
            <div class="grow title" title="${esc(c.title)}">${esc(c.title)}</div>
          </div>
          ${meta ? `<div class="sub">${esc(meta)}</div>` : ""}
          ${expanded ? renderCardDetail(c) : ""}
        </div>`
    })
    .join("")
}

/** @param {any} card */
function renderCardDetail(card) {
  const confirming = model.confirmDeleteId === card.id
  return `<div class="detail">
      ${card.question ? `<div class="flashcard-question" style="margin-bottom:6px">${esc(card.question)}</div>` : ""}
      ${card.tldr ? `<div class="tldr">${esc(card.tldr)}</div>` : ""}
      ${card.body ? `<div class="md">${renderMarkdown(card.body)}</div>` : ""}
      ${renderCodeBadges(card.code)}
      ${renderFollowupChips(card.id, card.followups)}
      ${renderAskBox(card.id)}
      <div class="detail-footer">
        <button class="${confirming ? "danger" : "ghost"}" data-act="delete-card" data-id="${esc(card.id)}">${confirming ? "确认删除" : "删除"}</button>
      </div>
    </div>`
}

/**
 * 卡片页底部紧凑回收站折叠行。
 * @param {any[]} trash
 */
function renderTrashSection(trash) {
  if (!trash.length) return ""
  const rows = model.trashOpen
    ? `<div class="trash-list">${trash
        .map((item) => {
          const target = String(item.trash_name || item.id || "")
          const restoring = Boolean(model.restoring[target])
          const timeText = formatRelativeTime(item.trashed_at)
          const timeTitle = formatAbsoluteTime(item.trashed_at)
          return `<div class="list-row trash-row">
              <div class="row">
                <div class="grow title mono" title="${esc(item.id)}">${esc(item.id)}</div>
                <button data-act="restore-card" data-target="${esc(target)}" ${restoring ? "disabled" : ""}>${restoring ? "恢复中…" : "恢复"}</button>
              </div>
              ${timeText ? `<div class="sub" title="${esc(timeTitle)}">${esc(timeText)}</div>` : ""}
            </div>`
        })
        .join("")}</div>`
    : ""
  return `<div class="trash-section">
      <div class="trash-toggle" data-act="toggle-trash">
        <span class="caret">${model.trashOpen ? "▾" : "▸"}</span>
        <span>回收站 (${trash.length})</span>
      </div>
      ${rows}
    </div>`
}

/**
 * 会话页：顶部紧凑模型选择 + 待选要点区 + 当前项目最近会话列表。
 * @param {any} state
 */
function renderSessionsPage(state) {
  const providers = state.providers ?? []
  const config = state.config ?? { providerId: null, model: "" }
  const currentProvider = providers.find(
    (/** @type {any} */ p) => String(p.id) === String(config.providerId)
  )
  const providerOptions = providers
    .map(
      (/** @type {any} */ p) =>
        `<option value="${esc(String(p.id))}" ${String(p.id) === String(config.providerId) ? "selected" : ""}>${esc(p.name)}${p.hasKey ? "" : " (无Key)"}</option>`
    )
    .join("")

  const models = currentProvider?.models ?? []
  const modelList =
    config.model && !models.includes(config.model)
      ? [config.model, ...models]
      : models
  const modelOptions = modelList
    .map(
      (/** @type {string} */ m) =>
        `<option value="${esc(m)}" ${m === config.model ? "selected" : ""}>${esc(m)}</option>`
    )
    .join("")

  const modelBar = `<div class="model-bar">
      <select data-field="providerId">${providerOptions || `<option value="">-</option>`}</select>
      <select data-field="model">${modelOptions || `<option value="">-</option>`}</select>
      <button class="ghost" data-act="reload">刷新</button>
    </div>`

  const candidates = Array.isArray(state.staging?.candidates)
    ? state.staging.candidates
    : []
  const stagingHtml = candidates.length
    ? `<div class="staging-section">
        <div class="section-head">
          <span>待选要点</span>
          <span class="counter">${candidates.length}</span>
        </div>
        ${candidates.map((/** @type {any} */ c) => renderCandidateRow(c)).join("")}
      </div>`
    : ""

  const sessions = state.sessions ?? []
  const sessionsHead =
    candidates.length && sessions.length
      ? `<div class="section-head"><span>会话</span><span class="counter">${sessions.length}</span></div>`
      : ""
  const rows = sessions
    .map((/** @type {any} */ s) => {
      const status = model.extracts[s.id]
      const running = status === "running"
      const relTime = formatRelativeTime(s.updatedAt)
      const absTime = formatAbsoluteTime(s.updatedAt)
      const btn = running
        ? `<span class="muted">整理中…</span>`
        : `<button data-act="extract" data-id="${esc(s.id)}">${s.extracted ? "重新整理" : "整理要点"}</button>`

      const metaParts = []
      if (s.agent)
        metaParts.push(`<span class="sub-text">${esc(s.agent)}</span>`)
      if (relTime) {
        metaParts.push(
          `<span class="sub-text" title="${esc(absTime)}">${esc(relTime)}</span>`
        )
      }
      if (s.pendingCount > 0) {
        metaParts.push(
          `<span class="badge project">待选 ${s.pendingCount}</span>`
        )
      }
      if (s.acceptedCount > 0) {
        metaParts.push(`<span class="badge">已收 ${s.acceptedCount}</span>`)
      }

      return `<div class="list-row">
          <div class="row">
            <div class="grow title" data-act="open-session" data-id="${esc(s.id)}" title="${esc(s.title || s.id)}">${esc(s.title || s.id)}</div>
            ${btn}
          </div>
          ${metaParts.length ? `<div class="sub-row">${metaParts.join("")}</div>` : ""}
          ${status && !running ? `<div class="error">${esc(status)}</div>` : ""}
        </div>`
    })
    .join("")

  const more =
    sessions.length >= model.sessionLimit
      ? `<button class="more" data-act="more-sessions">更多</button>`
      : ""

  return `${modelBar}${stagingHtml}${sessionsHead}${rows}${more}`
}

/**
 * 渲染单条待选要点（紧凑可展开 + 相似提示 + 收下/合并/追问/略过 + 轻量原地追问）。
 * @param {any} cand
 */
function renderCandidateRow(cand) {
  const expanded = Boolean(model.expandedCandidates[cand.id])
  const askOpen = Boolean(model.openCandidateAsk[cand.id])
  const busy = Boolean(model.candidateBusy[cand.id])
  const hasRedacted = Array.isArray(cand.redacted) && cand.redacted.length > 0
  const hasDetail = Boolean(
    cand.body ||
    (Array.isArray(cand.code) && cand.code.length) ||
    (Array.isArray(cand.followups) && cand.followups.length)
  )
  const similar = cand.similar_to ?? null

  const detailHtml =
    expanded && hasDetail
      ? `<div class="detail cand-detail">
          ${cand.body ? `<div class="md">${renderMarkdown(cand.body)}</div>` : ""}
          ${renderCodeBadges(cand.code)}
          ${renderCandidateFollowupChips(cand.id, cand.followups)}
        </div>`
      : ""

  const actionBtns = similar
    ? `<button class="primary" data-act="accept-candidate" data-id="${esc(cand.id)}" data-merge-into="${esc(similar.id)}" ${busy ? "disabled" : ""}>合并到已有</button>
       <button data-act="accept-candidate" data-id="${esc(cand.id)}" ${busy ? "disabled" : ""}>仍收为新卡</button>
       <button data-act="toggle-cand-ask" data-id="${esc(cand.id)}" ${busy ? "disabled" : ""}>追问</button>
       <button class="ghost" data-act="dismiss-candidate" data-id="${esc(cand.id)}" ${busy ? "disabled" : ""}>略过</button>`
    : `<button class="primary" data-act="accept-candidate" data-id="${esc(cand.id)}" ${busy ? "disabled" : ""}>收下</button>
       <button data-act="toggle-cand-ask" data-id="${esc(cand.id)}" ${busy ? "disabled" : ""}>追问</button>
       <button class="ghost" data-act="dismiss-candidate" data-id="${esc(cand.id)}" ${busy ? "disabled" : ""}>略过</button>`

  return `<div class="list-row candidate-row ${expanded ? "expanded" : ""}">
      <div class="row" data-act="toggle-candidate" data-id="${esc(cand.id)}">
        <div class="grow title" title="${esc(cand.title)}">${esc(cand.title)}</div>
        ${hasRedacted ? `<span class="badge warn" title="${esc(cand.redacted.join("、"))}">已脱敏</span>` : ""}
      </div>
      ${cand.question ? `<div class="cand-question">${esc(cand.question)}</div>` : ""}
      ${cand.tldr ? `<div class="cand-tldr">${esc(cand.tldr)}</div>` : ""}
      ${renderMetaBadges(cand)}
      ${similar ? `<div class="similar-hint" title="${esc(similar.tldr || similar.title)}">相似: ${esc(similar.title)}</div>` : ""}
      ${detailHtml}
      <div class="cand-actions">${actionBtns}</div>
      ${askOpen ? renderCandidateAskBox(cand.id) : ""}
    </div>`
}

/**
 * @param {string} candidateId
 * @param {string[] | undefined} followups
 */
function renderCandidateFollowupChips(candidateId, followups) {
  if (!Array.isArray(followups) || !followups.length) return ""
  const qa = model.candidateQa[candidateId]
  const disabled = qa?.asking ? "disabled" : ""
  return `<div class="chips">${followups
    .map(
      (f) =>
        `<button class="chip" data-act="cand-ask-chip" data-id="${esc(candidateId)}" data-followup="${esc(f)}" ${disabled}>${esc(f)}</button>`
    )
    .join("")}</div>`
}

/** @param {string} candidateId */
function renderCandidateAskBox(candidateId) {
  const qa = ensureCandidateQa(candidateId)
  const turnsHtml = qa.turns
    .map((t) => {
      const nextChips =
        t.followups.length > 0
          ? `<div class="chips">${t.followups
              .map(
                (f) =>
                  `<button class="chip" data-act="cand-ask-chip" data-id="${esc(candidateId)}" data-followup="${esc(f)}" ${qa.asking ? "disabled" : ""}>${esc(f)}</button>`
              )
              .join("")}</div>`
          : ""
      return `<div class="qa-item">
          <div class="qa-q">${esc(t.question)}</div>
          <div class="md">${renderMarkdown(t.answer)}</div>
          ${nextChips}
        </div>`
    })
    .join("")

  return `<div class="ask-box cand-ask-box">
      ${turnsHtml}
      <div class="ask-form">
        <input type="text" data-cand-ask-input="${esc(candidateId)}" placeholder="追问" value="${esc(qa.draft)}" ${qa.asking ? "disabled" : ""} />
        <button data-act="cand-ask-send" data-id="${esc(candidateId)}" ${qa.asking ? "disabled" : ""}>${qa.asking ? "…" : "问"}</button>
      </div>
    </div>`
}

/** @param {any} card */
function renderMetaBadges(card) {
  const parts = []
  if (card.project) {
    parts.push(`<span class="badge project">${esc(card.project)}</span>`)
  }
  if (Array.isArray(card.tags)) {
    for (const tag of card.tags) {
      parts.push(`<span class="badge">${esc(tag)}</span>`)
    }
  }
  return parts.length ? `<div class="badges">${parts.join("")}</div>` : ""
}

/** @param {string[] | undefined} codeList */
function renderCodeBadges(codeList) {
  if (!Array.isArray(codeList) || !codeList.length) return ""
  return `<div class="badges" style="margin-top:6px">${codeList
    .map((p) => `<span class="badge mono">${esc(p)}</span>`)
    .join("")}</div>`
}

/**
 * @param {string} cardId
 * @param {string[] | undefined} followups
 */
function renderFollowupChips(cardId, followups) {
  if (!Array.isArray(followups) || !followups.length) return ""
  const qa = model.qaByCard[cardId]
  const disabled = qa?.asking ? "disabled" : ""
  return `<div class="chips">${followups
    .map(
      (f) =>
        `<button class="chip" data-act="ask-chip" data-id="${esc(cardId)}" data-followup="${esc(f)}" ${disabled}>${esc(f)}</button>`
    )
    .join("")}</div>`
}

/** @param {string} cardId */
function renderAskBox(cardId) {
  const qa = ensureQa(cardId)
  const turnsHtml = qa.turns
    .map((t, idx) => {
      const appendBtn = t.appended
        ? `<span class="muted">已补进</span>`
        : `<button data-act="append-qa" data-id="${esc(cardId)}" data-idx="${idx}" ${t.appending ? "disabled" : ""}>${t.appending ? "补进中…" : "补进卡片"}</button>`
      const saveNewBtn = t.savedAsNew
        ? `<span class="muted">已存新卡</span>`
        : `<button data-act="save-new-qa" data-id="${esc(cardId)}" data-idx="${idx}" ${t.savingNew ? "disabled" : ""}>${t.savingNew ? "保存中…" : "另存新卡"}</button>`
      const nextChips =
        t.followups.length > 0
          ? `<div class="chips">${t.followups
              .map(
                (f) =>
                  `<button class="chip" data-act="ask-chip" data-id="${esc(cardId)}" data-followup="${esc(f)}" ${qa.asking ? "disabled" : ""}>${esc(f)}</button>`
              )
              .join("")}</div>`
          : ""
      return `<div class="qa-item">
          <div class="qa-q">${esc(t.question)}</div>
          <div class="md">${renderMarkdown(t.answer)}</div>
          <div class="qa-actions">${appendBtn}${saveNewBtn}</div>
          ${nextChips}
        </div>`
    })
    .join("")

  return `<div class="ask-box">
      ${turnsHtml}
      <div class="ask-form">
        <input type="text" data-ask-input="${esc(cardId)}" placeholder="追问" value="${esc(qa.draft)}" ${qa.asking ? "disabled" : ""} />
        <button data-act="ask-send" data-id="${esc(cardId)}" ${qa.asking ? "disabled" : ""}>${qa.asking ? "…" : "问"}</button>
      </div>
    </div>`
}

/** @param {any} state */
function filterCards(state) {
  const cards = state.cards ?? []
  const projectSlug = currentProjectSlug(state.project)
  const q = model.cardsQuery.trim().toLowerCase()
  return cards.filter((/** @type {any} */ c) => {
    if (
      model.cardsScope === "project" &&
      projectSlug &&
      String(c.project ?? "").toLowerCase() !== projectSlug
    ) {
      return false
    }
    if (!q) return true
    const hay = [
      c.title,
      c.question,
      c.tldr,
      c.project,
      ...(Array.isArray(c.tags) ? c.tags : []),
      c.body,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
    return hay.includes(q)
  })
}

/** @param {any} project */
function currentProjectSlug(project) {
  if (!project) return ""
  const root = String(project.root ?? "").replace(/\/+$/, "")
  const base = root ? root.split("/").pop() : ""
  return String(base || project.name || "").toLowerCase()
}

// ---- 事件监听 ----

app.addEventListener("click", (event) => {
  const el = /** @type {HTMLElement} */ (event.target).closest("[data-act]")
  if (!(el instanceof HTMLElement)) return
  const { act, id, quality, scope, followup, idx, mergeInto, target } =
    el.dataset

  if (act === "reload") {
    void load()
  } else if (act === "flip") {
    if (!model.flipped) {
      model.flipped = true
      render()
    }
  } else if (
    act === "grade" &&
    id &&
    (quality === "again" || quality === "hard" || quality === "good")
  ) {
    void gradeCard(id, quality)
  } else if (act === "ask-chip" && id && followup) {
    void askCard(id, followup, followup)
  } else if (act === "ask-send" && id) {
    const qa = ensureQa(id)
    void askCard(id, qa.draft, null)
  } else if (act === "append-qa" && id && idx !== undefined) {
    void appendQaToCard(id, Number(idx))
  } else if (act === "save-new-qa" && id && idx !== undefined) {
    void saveQaAsNewCard(id, Number(idx))
  } else if (act === "scope" && (scope === "project" || scope === "all")) {
    model.cardsScope = scope
    model.confirmDeleteId = null
    render()
  } else if (act === "toggle-card" && id) {
    model.expandedCardId = model.expandedCardId === id ? null : id
    model.confirmDeleteId = null
    render()
  } else if (act === "delete-card" && id) {
    if (model.confirmDeleteId === id) {
      void deleteCard(id)
    } else {
      model.confirmDeleteId = id
      render()
    }
  } else if (act === "toggle-trash") {
    model.trashOpen = !model.trashOpen
    render()
  } else if (act === "restore-card" && target) {
    void restoreCard(target)
  } else if (act === "toggle-candidate" && id) {
    model.expandedCandidates[id] = !model.expandedCandidates[id]
    render()
  } else if (act === "accept-candidate" && id) {
    void acceptCandidate(id, mergeInto || null)
  } else if (act === "dismiss-candidate" && id) {
    void dismissCandidate(id)
  } else if (act === "toggle-cand-ask" && id) {
    const nextOpen = !model.openCandidateAsk[id]
    model.openCandidateAsk[id] = nextOpen
    render()
    if (nextOpen) {
      const escapedId =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(id)
          : id.replace(/([^\w-])/g, "\\$1")
      const inputEl = app.querySelector(
        `input[data-cand-ask-input="${escapedId}"]`
      )
      if (inputEl instanceof HTMLInputElement) {
        inputEl.focus()
      }
    }
  } else if (act === "cand-ask-chip" && id && followup) {
    void askCandidate(id, followup)
  } else if (act === "cand-ask-send" && id) {
    const qa = ensureCandidateQa(id)
    void askCandidate(id, qa.draft)
  } else if (act === "extract" && id) {
    const session = model.state?.sessions?.find(
      (/** @type {any} */ s) => s.id === id
    )
    if (session) void extractSession(session)
  } else if (act === "open-session" && id) {
    const session = model.state?.sessions?.find(
      (/** @type {any} */ s) => s.id === id
    )
    if (session?.id && berth.sessions?.open) {
      void berth.sessions.open({
        agent: session.agent,
        sessionId: session.id,
        cwd: session.cwd,
        title: session.title,
      })
    }
  } else if (act === "more-sessions") {
    model.sessionLimit += SESSION_PAGE_SIZE
    void load()
  }
})

app.addEventListener("input", (event) => {
  const target = /** @type {HTMLInputElement | HTMLSelectElement} */ (
    event.target
  )
  const { filter, field, askInput, candAskInput } = target.dataset

  if (filter === "cardsQuery") {
    model.cardsQuery = target.value
    const list = document.getElementById("cards-list")
    const count = document.getElementById("cards-count")
    if (list && model.state) {
      const filtered = filterCards(model.state)
      list.innerHTML = renderCardsList(filtered)
      if (count) count.textContent = String(filtered.length)
    }
    return
  }

  if (askInput) {
    ensureQa(askInput).draft = target.value
    return
  }

  if (candAskInput) {
    ensureCandidateQa(candAskInput).draft = target.value
    return
  }

  if (field && model.state?.config) {
    if (field === "providerId") {
      const nextId = target.value === "" ? null : Number(target.value)
      model.state.config.providerId = Number.isNaN(nextId)
        ? target.value
        : nextId
      const provider = (model.state.providers ?? []).find(
        (/** @type {any} */ p) =>
          String(p.id) === String(model.state.config.providerId)
      )
      if (
        provider &&
        Array.isArray(provider.models) &&
        provider.models.length
      ) {
        if (!provider.models.includes(model.state.config.model)) {
          model.state.config.model = provider.models[0]
        }
      }
      saveConfigDebounced()
      render()
    } else if (field === "model") {
      model.state.config.model = target.value
      saveConfigDebounced()
    }
  }
})

app.addEventListener("keydown", (event) => {
  const target = /** @type {HTMLElement} */ (event.target)
  const askInputId = target?.dataset?.askInput
  if (askInputId && event.key === "Enter" && !event.isComposing) {
    event.preventDefault()
    const qa = ensureQa(askInputId)
    void askCard(askInputId, qa.draft, null)
    return
  }
  const candAskInputId = target?.dataset?.candAskInput
  if (candAskInputId && event.key === "Enter" && !event.isComposing) {
    event.preventDefault()
    const qa = ensureCandidateQa(candAskInputId)
    void askCandidate(candAskInputId, qa.draft)
  }
})

window.addEventListener("keydown", (event) => {
  if (model.page !== "review" || !model.state?.due?.length) return
  const tag = /** @type {HTMLElement | null} */ (document.activeElement)
    ?.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return

  if (event.code === "Space" && !model.flipped) {
    event.preventDefault()
    model.flipped = true
    render()
    return
  }
  if (model.flipped && !model.grading) {
    const cardId = model.state.due[0].id
    if (event.key === "1") void gradeCard(cardId, "again")
    else if (event.key === "2") void gradeCard(cardId, "hard")
    else if (event.key === "3") void gradeCard(cardId, "good")
  }
})

// ---- 安全 Markdown 渲染与工具 ----

/** @param {string} text */
function esc(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

/**
 * 截断文本至最多 maxChars 个字符。
 * @param {string} text
 * @param {number} maxChars
 */
function truncateChars(text, maxChars) {
  const clean = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return clean
  return chars.slice(0, maxChars).join("").trim()
}

/**
 * 从 Markdown 回答中提取首句并限制在 maxChars 字以内。
 * @param {string} answer
 * @param {number} maxChars
 */
function extractFirstSentence(answer, maxChars) {
  const stripped = String(answer ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\r\n?/g, "\n")
  const lines = stripped
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:#{1,6}\s+|[-*•>]\s+|\d+[.)、]\s+)/, "")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\*([^*]+)\*/g, "$1")
        .trim()
    )
    .filter(Boolean)
  const base =
    lines[0] ??
    String(answer ?? "")
      .replace(/\s+/g, " ")
      .trim()
  if (!base) return ""
  const match = base.match(/^.+?[。！？!?](?:\s|$)|^.+?\.(?:\s|$)/)
  const sentence = (match ? match[0] : base).trim()
  return truncateChars(sentence, maxChars)
}

/**
 * 轻量安全 Markdown 渲染：先提取围栏代码块并转义，其余文本经转义后再还原行内样式，防止 XSS。
 * @param {string} md
 */
function renderMarkdown(md) {
  const src = String(md ?? "")
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
  /** @type {string[]} */
  const codeBlocks = []
  const placeholderPrefix = "\u0000CODEBLOCK"

  const stripped = src.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => {
    const idx = codeBlocks.length
    codeBlocks.push(`<pre><code>${esc(code.replace(/\n$/, ""))}</code></pre>`)
    return `\n${placeholderPrefix}${idx}\u0000\n`
  })

  const lines = stripped.split("\n")
  /** @type {string[]} */
  const out = []
  /** @type {string[]} */
  let para = []
  /** @type {"ul" | "ol" | null} */
  let listType = null
  /** @type {string[]} */
  let listItems = []

  const flushPara = () => {
    if (!para.length) return
    out.push(`<p>${para.map(renderInline).join("<br>")}</p>`)
    para = []
  }

  const flushList = () => {
    if (!listType || !listItems.length) return
    out.push(
      `<${listType}>${listItems.map((it) => `<li>${renderInline(it)}</li>`).join("")}</${listType}>`
    )
    listType = null
    listItems = []
  }

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    const blockMatch = line.trim().match(/^\u0000CODEBLOCK(\d+)\u0000$/)
    if (blockMatch) {
      flushPara()
      flushList()
      out.push(codeBlocks[Number(blockMatch[1])])
      continue
    }
    if (!line.trim()) {
      flushPara()
      flushList()
      continue
    }
    const heading = line.match(/^#{1,4}\s+(.+)$/)
    if (heading) {
      flushPara()
      flushList()
      out.push(`<h3>${renderInline(heading[1])}</h3>`)
      continue
    }
    const ul = line.match(/^\s*[-*•]\s+(.+)$/)
    if (ul) {
      flushPara()
      if (listType !== "ul") {
        flushList()
        listType = "ul"
      }
      listItems.push(ul[1])
      continue
    }
    const ol = line.match(/^\s*\d+[.)]\s+(.+)$/)
    if (ol) {
      flushPara()
      if (listType !== "ol") {
        flushList()
        listType = "ol"
      }
      listItems.push(ol[1])
      continue
    }
    flushList()
    para.push(line)
  }
  flushPara()
  flushList()
  return out.join("")
}

/**
 * 渲染行内代码、加粗与斜体（先转义 HTML）。
 * @param {string} text
 */
function renderInline(text) {
  /** @type {string[]} */
  const inlineCodes = []
  const withPlaceholders = String(text)
    .replace(/\u0000/g, "")
    .replace(/`([^`]+)`/g, (_, code) => {
      const idx = inlineCodes.length
      inlineCodes.push(`<code>${esc(code)}</code>`)
      return `\u0000IC${idx}\u0000`
    })
  let html = esc(withPlaceholders)
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
  return html.replace(
    /\u0000IC(\d+)\u0000/g,
    (_, idx) => inlineCodes[Number(idx)] ?? ""
  )
}

/**
 * 将数字时间戳、ISO 字符串或紧凑回收站时间（YYYYMMDDTHHMMSS）解析为毫秒数。
 * @param {number | string | null | undefined} value
 */
function parseTimestamp(value) {
  if (value === null || value === undefined || value === "") return Number.NaN
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return Number.NaN
    return value > 0 && value < 1e12 ? value * 1000 : value
  }
  const str = String(value).trim()
  if (!str) return Number.NaN
  if (/^\d+$/.test(str)) {
    const num = Number(str)
    return num > 0 && num < 1e12 ? num * 1000 : num
  }
  const compact = str.match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:-\d+)?$/
  )
  if (compact) {
    return new Date(
      Number(compact[1]),
      Number(compact[2]) - 1,
      Number(compact[3]),
      Number(compact[4]),
      Number(compact[5]),
      Number(compact[6])
    ).getTime()
  }
  return Date.parse(str)
}

/** @param {number | string | null | undefined} value */
function formatAbsoluteTime(value) {
  const ms = parseTimestamp(value)
  if (!Number.isFinite(ms)) return ""
  const d = new Date(ms)
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** @param {number | string | null | undefined} value */
function formatRelativeTime(value) {
  const ms = parseTimestamp(value)
  if (!Number.isFinite(ms)) return ""
  const diffSec = Math.floor((Date.now() - ms) / 1000)
  if (diffSec < 60) return "刚刚"
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}小时前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 30) return `${diffDay}天前`
  const d = new Date(ms)
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0")
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export {}
