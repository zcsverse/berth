// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 页面经 berth.scripts.run("ui/api.js", { action, ... }) 调用的后端。
// 所有知识库读写、SM-2 调度、原地追问、候选要点整理与回收站恢复均经 python3 调用 kb.py，
// 模型请求在 kb.py 内经 `berth provider run` 本地代理转发，不碰终端、不读真密钥。

const CONFIG_KEY = "config"
const DEFAULT_PROVIDER = "Deepseek"
const DEFAULT_MODEL = "deepseek-flash"

/** @param {any} input */
export default async function handleKbCardsApi(input) {
  switch (input?.action) {
    case "state":
      return await loadState(Number(input.limit) || 30)
    case "saveConfig":
      return await saveConfig(input.config)
    case "grade":
      return await gradeCard(
        String(input.id ?? ""),
        String(input.quality ?? "")
      )
    case "ask":
      return await askCard(
        String(input.id ?? ""),
        String(input.question ?? ""),
        Array.isArray(input.history) ? input.history : []
      )
    case "append":
      return await appendQa(
        String(input.id ?? ""),
        String(input.question ?? ""),
        String(input.answer ?? ""),
        input.resolvedFollowup ? String(input.resolvedFollowup) : null
      )
    case "saveNew":
      return await saveNewCard(input.card ?? input)
    case "extract":
      return await extractSession(
        String(input.sessionId ?? ""),
        input.agent ? String(input.agent) : null
      )
    case "accept":
      return await acceptCandidate(
        String(input.candidateId ?? input.id ?? ""),
        input.mergeInto ?? input.merge_into ?? null
      )
    case "dismiss":
      return await dismissCandidate(String(input.candidateId ?? input.id ?? ""))
    case "askCandidate":
      return await askCandidate(
        String(input.candidateId ?? input.id ?? ""),
        String(input.question ?? ""),
        Array.isArray(input.history) ? input.history : []
      )
    case "delete":
      return await deleteCard(String(input.id ?? ""))
    case "restore":
      return await restoreCard(
        String(input.target ?? input.trashName ?? input.id ?? ""),
        Boolean(input.force)
      )
    default:
      throw new Error(`unknown action: ${input?.action}`)
  }
}

/** 从环境变量或插件数据目录推导 BERTH_HOME 与包内 private/kb.py 路径。 */
function resolvePaths() {
  const vars = berth.env.vars ?? {}
  let berthHome = (vars.BERTH_HOME ?? "").trim()
  if (!berthHome && berth.storage.dir) {
    const m = berth.storage.dir
      .replace(/\/+$/, "")
      .match(/^(.*)\/state\/[^/]+$/)
    if (m && m[1]) berthHome = m[1]
  }
  if (!berthHome && vars.HOME) {
    berthHome = `${vars.HOME.replace(/\/+$/, "")}/.berth`
  }
  if (!berthHome) {
    throw new Error("无法确定 BERTH_HOME 路径")
  }
  const cleanHome = berthHome.replace(/\/+$/, "")
  const kbScript =
    (vars.BERTH_KB_SCRIPT ?? "").trim() ||
    `${cleanHome}/tools/kb-cards/private/kb.py`
  return { berthHome: cleanHome, kbScript }
}

/**
 * 调用 kb.py 并解析 JSON 输出。
 * @param {string[]} args
 * @param {{ stdin?: string, timeoutMs?: number }} [options]
 */
async function kbJson(args, options) {
  const { berthHome, kbScript } = resolvePaths()
  const run = await berth.process.exec(
    "python3",
    [kbScript, "--home", berthHome, ...args],
    options
  )
  if (run.code !== 0) {
    throw new Error(
      extractError(run.stderr || run.stdout || `exit ${run.code}`)
    )
  }
  const text = (run.stdout ?? "").trim()
  return text ? JSON.parse(text) : {}
}

/** @param {string} raw */
function extractError(raw) {
  const trimmed = raw.trim()
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim()
    }
  } catch {
    // 非 JSON 错误文本直接截取末尾几行
  }
  return trimmed.split("\n").slice(-6).join("\n")
}

/** 获取 Berth 中可用的 chat 协议服务商列表。 */
async function chatProviders() {
  try {
    const run = await berth.process.exec("berth", [
      "provider",
      "list",
      "--json",
    ])
    if (run.code !== 0) return []
    const parsed = JSON.parse(run.stdout)
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.providers)
        ? parsed.providers
        : []
    return list
      .filter((/** @type {any} */ p) => p && p.protocol === "chat")
      .map((/** @type {any} */ p) => ({
        id: p.id,
        name: p.name,
        hasKey: Boolean(p.hasKey),
        models: Array.isArray(p.models) ? p.models : [],
      }))
  } catch {
    return []
  }
}

/** @param {any[]} providers */
function defaultConfig(providers) {
  const prefName = DEFAULT_PROVIDER.toLowerCase()
  const preferred =
    providers.find(
      (p) => String(p.name ?? "").toLowerCase() === prefName && p.hasKey
    ) ??
    providers.find(
      (p) =>
        String(p.name ?? "")
          .toLowerCase()
          .includes(prefName) && p.hasKey
    ) ??
    providers.find((p) => p.hasKey) ??
    providers[0] ??
    null
  const models = preferred?.models ?? []
  const model = models.includes(DEFAULT_MODEL)
    ? DEFAULT_MODEL
    : (models[0] ?? DEFAULT_MODEL)
  return {
    providerId: preferred?.id ?? null,
    model,
  }
}

/**
 * 读取配置并与当前可用服务商对齐。
 * @param {any[]} providers
 */
async function getConfig(providers) {
  /** @type {any} */
  const saved = await berth.storage.get(CONFIG_KEY)
  const fallback = defaultConfig(providers)
  if (!saved || typeof saved !== "object") return fallback
  const providerId =
    saved.providerId !== undefined && saved.providerId !== ""
      ? saved.providerId
      : fallback.providerId
  const model =
    typeof saved.model === "string" && saved.model.trim()
      ? saved.model.trim()
      : fallback.model
  return { providerId, model }
}

/** @param {any} cfg */
async function saveConfig(cfg) {
  const next = {
    providerId:
      cfg?.providerId === "" || cfg?.providerId === undefined
        ? null
        : cfg.providerId,
    model: typeof cfg?.model === "string" ? cfg.model.trim() : "",
  }
  await berth.storage.set(CONFIG_KEY, next)
  return { ok: true, config: next }
}

/** @param {number} limit */
async function loadState(limit) {
  const [project, providers] = await Promise.all([
    berth.env.project(),
    chatProviders(),
  ])

  const projectArgs = project ? ["--project", project.root] : []
  const [config, stats, dueRes, cardsRes, stagingRes, trashRes, sessions] =
    await Promise.all([
      getConfig(providers),
      kbJson(["stats", ...projectArgs]),
      kbJson(["due", ...projectArgs, "--limit", "50"]),
      kbJson(["list", "--full", "--limit", "200"]),
      kbJson(["staging", "--status", "pending", ...projectArgs]),
      kbJson(["restore", "--list"]),
      project ? loadSessions(project.root, limit) : Promise.resolve([]),
    ])

  return {
    project,
    stats,
    due: Array.isArray(dueRes?.cards) ? dueRes.cards : [],
    cards: Array.isArray(cardsRes?.cards) ? cardsRes.cards : [],
    staging: {
      candidates: Array.isArray(stagingRes?.candidates)
        ? stagingRes.candidates
        : [],
      counts: stagingRes?.counts ?? {
        pending: 0,
        accepted: 0,
        dismissed: 0,
        total: 0,
      },
    },
    trash: Array.isArray(trashRes?.trash) ? trashRes.trash : [],
    sessions,
    providers,
    config,
  }
}

/**
 * @param {string} projectRoot
 * @param {number} limit
 */
async function loadSessions(projectRoot, limit) {
  try {
    const res = await kbJson([
      "sessions",
      "--project",
      projectRoot,
      "--limit",
      String(limit),
    ])
    const list = Array.isArray(res?.sessions) ? res.sessions : []
    return list.map((/** @type {any} */ s) => ({
      id: String(s.session_id ?? s.id ?? ""),
      agent: String(s.agent ?? ""),
      title: String(s.title ?? ""),
      updatedAt: s.updated_at ?? null,
      live: Boolean(s.live),
      cwd: String(s.cwd ?? ""),
      group: s.group_name ? String(s.group_name) : "",
      origin: s.origin ? String(s.origin) : "",
      extracted: Boolean(s.extracted),
      extractedAt: s.extracted_at ?? null,
      pendingCount: Number(s.pending_count) || 0,
      acceptedCount: Number(s.accepted_count) || 0,
      dismissedCount: Number(s.dismissed_count) || 0,
      cardIds: Array.isArray(s.card_ids) ? s.card_ids : [],
    }))
  } catch {
    return []
  }
}

/**
 * @param {string} id
 * @param {string} quality
 */
async function gradeCard(id, quality) {
  if (!id) throw new Error("缺少卡片 id")
  return await kbJson(["grade", id, quality])
}

/**
 * 为追问命令追加服务商与模型参数。
 * @param {string[]} args
 */
async function appendModelArgs(args) {
  const providers = await chatProviders()
  const config = await getConfig(providers)
  if (config.providerId !== null && config.providerId !== "") {
    args.push("--provider-id", String(config.providerId))
  }
  if (config.model) {
    args.push("--model", config.model)
  }
}

/**
 * @param {string} id
 * @param {string} question
 * @param {Array<{ role: string, content: string }>} history
 */
async function askCard(id, question, history) {
  if (!id) throw new Error("缺少卡片 id")
  if (!question.trim()) throw new Error("请输入追问内容")
  const args = ["ask", id, question.trim()]
  if (history.length > 0) {
    args.push("--history-json", JSON.stringify(history))
  }
  await appendModelArgs(args)
  return await kbJson(args, { timeoutMs: 120000 })
}

/**
 * @param {string} id
 * @param {string} question
 * @param {string} answer
 * @param {string | null} resolvedFollowup
 */
async function appendQa(id, question, answer, resolvedFollowup) {
  if (!id) throw new Error("缺少卡片 id")
  const args = ["append", id, "--question", question, "--answer", answer]
  if (resolvedFollowup) {
    args.push("--resolved-followup", resolvedFollowup)
  }
  return await kbJson(args)
}

/**
 * 经 stdin JSON 另存为新卡片（常用于将追问结果独立建卡并关联原卡）。
 * @param {any} data
 */
async function saveNewCard(data) {
  const payload = {
    title: String(data?.title ?? "").trim(),
    question: String(data?.question ?? "").trim(),
    tldr: String(data?.tldr ?? "").trim(),
    body: String(data?.body ?? "").trim(),
    project: String(data?.project ?? "").trim(),
    tags: Array.isArray(data?.tags) ? data.tags : [],
    followups: Array.isArray(data?.followups) ? data.followups : [],
    related_to: Array.isArray(data?.related_to)
      ? data.related_to
      : Array.isArray(data?.relatedTo)
        ? data.relatedTo
        : [],
  }
  if (!payload.title && !payload.question) {
    throw new Error("缺少卡片标题或问题")
  }
  return await kbJson(["save-new", "--json-stdin"], {
    stdin: JSON.stringify(payload),
  })
}

/**
 * 从会话提取候选要点（仅写入 .staging.json，不直接写正式卡片库）。
 * @param {string} sessionId
 * @param {string | null} agent
 */
async function extractSession(sessionId, agent) {
  const project = await berth.env.project()
  if (!project) throw new Error("没有打开项目")
  if (!sessionId) throw new Error("缺少会话 id")
  const args = ["extract", sessionId, "--project", project.root]
  if (agent) {
    args.push("--agent", agent)
  }
  await appendModelArgs(args)
  return await kbJson(args, { timeoutMs: 210000 })
}

/**
 * 收下候选要点为新卡，或合并到指定已有卡片。
 * @param {string} candidateId
 * @param {string | null} mergeInto
 */
async function acceptCandidate(candidateId, mergeInto) {
  if (!candidateId) throw new Error("缺少候选 id")
  const args = ["accept", candidateId]
  const mergeTarget = mergeInto ? String(mergeInto).trim() : ""
  if (mergeTarget) {
    args.push("--merge-into", mergeTarget)
  }
  return await kbJson(args)
}

/** @param {string} candidateId */
async function dismissCandidate(candidateId) {
  if (!candidateId) throw new Error("缺少候选 id")
  return await kbJson(["dismiss", candidateId])
}

/**
 * 收下前对候选要点原地追问。
 * @param {string} candidateId
 * @param {string} question
 * @param {Array<{ role: string, content: string }>} history
 */
async function askCandidate(candidateId, question, history) {
  if (!candidateId) throw new Error("缺少候选 id")
  if (!question.trim()) throw new Error("请输入追问内容")
  const args = ["ask-candidate", candidateId, question.trim()]
  if (history.length > 0) {
    args.push("--history-json", JSON.stringify(history))
  }
  await appendModelArgs(args)
  return await kbJson(args, { timeoutMs: 120000 })
}

/** @param {string} id */
async function deleteCard(id) {
  if (!id) throw new Error("缺少卡片 id")
  return await kbJson(["delete", id])
}

/**
 * 从回收站恢复软删除的卡片。
 * @param {string} target
 * @param {boolean} force
 */
async function restoreCard(target, force) {
  const cleaned = target.trim()
  if (!cleaned) throw new Error("缺少待恢复卡片标识")
  const args = ["restore", cleaned]
  if (force) {
    args.push("--force")
  }
  return await kbJson(args)
}
