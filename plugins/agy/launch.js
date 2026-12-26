// @ts-check
/// <reference path="../berth-plugin.d.ts" />
// 按启动栏选择启动 Antigravity CLI。
//
// 隔离方式（agy 1.2.13 实测）：选不选专家都用会话专属自定义 agent（`--agent berth-<id>-<pid>`，退出即删）。
//
// - agent.md 设 `inheritCustomizations: false` + `inheritMcp: false`：不继承 ~/.gemini 的
//   GEMINI.md、config/skills、config/plugins、mcp_config.json。这个开关连项目级也一起关，
//   所以启动时按 agy 的发现规则（cwd 向上到仓库根）把项目 GEMINI.md / AGENTS.md /
//   `.agents/rules/*.md` 列进 `rules:`，把 `.agents/skills/*` 列进 `skills:`。
//   已知差异：子目录里的 GEMINI.md 不再随打开文件按需加载；项目 `.agents/` 下的 agents /
//   plugins / mcp_config.json / hooks.json 不转发，存在时在计划 `projectNotForwarded` 列出。
// - 专家 skills、Berth 与专家的 MCP 打成会话插件（`plugins:` 指向临时目录，内含 skills/ 与 mcp_config.json）；
//   agy 没有原生插件格式，专家插件（Claude 格式）一律跳过（不导出 isNativePlugin）。
// - prompt 写在 agent.md 正文，追加在 agy 默认系统提示词之后。
// - 自定义 agent 必须显式列工具，否则没有写文件 / 执行命令能力；TOOLS 取默认 agent 的工具全集。

const { fs, process } = berth

/** @type {Record<string, string[]>} */
const MODES = {
  "accept-edits": ["--mode", "accept-edits"],
  plan: ["--mode", "plan"],
  bypass: ["--dangerously-skip-permissions"],
}

const AGY_AGENTS_HOME = "~/.gemini/config/agents"
const AGY_SETTINGS = "~/.gemini/antigravity-cli/settings.json"
const STATUSLINE = "berth tools run agy private/statusline.js"
const TITLE = "berth tools run agy private/title.js"
const CUSTOMIZATION_ROOTS = [".agents", ".agent", "_agents", "_agent"]
const NOT_FORWARDED = [
  "agents",
  "plugins",
  "mcp_config.json",
  "hooks.json",
  "skills.json",
  "rules.json",
  "plugins.json",
  "agents.json",
]
const TOOLS = [
  "ask_question",
  "define_subagent",
  "invoke_subagent",
  "manage_subagents",
  "view_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "run_command",
  "list_dir",
  "grep_search",
  "find_by_name",
  "read_url_content",
  "search_web",
  "send_message",
  "schedule",
  "manage_task",
  "generate_image",
]
const DOC_KEYS = new Set([
  "_comment",
  "_status",
  "_alternatives",
  "name",
  "description",
  "protocolVersion",
  "type",
])

const isFile = async (/** @type {string} */ path) =>
  (await fs.stat(path))?.kind === "file"
const isDir = async (/** @type {string} */ path) =>
  (await fs.stat(path))?.kind === "dir"
const listOrEmpty = async (/** @type {string} */ dir) =>
  (await isDir(dir)) ? await fs.list(dir) : []

/** cwd 向上到仓库根（含 .git 的目录），根在前；不在仓库里只看 cwd。 */
async function projectDirs(/** @type {string} */ cwd) {
  const chain = [cwd]
  for (let dir = cwd; dir !== "/"; )
    chain.push((dir = dir.slice(0, dir.lastIndexOf("/")) || "/"))
  for (let index = 0; index < chain.length; index += 1) {
    if (await fs.stat(`${chain[index] === "/" ? "" : chain[index]}/.git`))
      return chain.slice(0, index + 1).reverse()
  }
  return [cwd]
}

async function projectCustomizations(/** @type {string} */ cwd) {
  /** @type {string[]} */
  const rules = []
  /** @type {string[]} */
  const skills = []
  /** @type {string[]} */
  const skipped = []
  for (const directory of await projectDirs(cwd)) {
    const prefix = directory === "/" ? "" : directory
    for (const name of ["GEMINI.md", "AGENTS.md"])
      if (await isFile(`${prefix}/${name}`)) rules.push(`${prefix}/${name}`)
    for (const root of CUSTOMIZATION_ROOTS) {
      const base = `${prefix}/${root}`
      for (const name of (await listOrEmpty(`${base}/rules`))
        .filter((name) => name.endsWith(".md"))
        .sort()) {
        rules.push(`${base}/rules/${name}`)
      }
      for (const name of (await listOrEmpty(`${base}/skills`)).sort()) {
        if (await fs.stat(`${base}/skills/${name}/SKILL.md`))
          skills.push(`${base}/skills/${name}`)
      }
      for (const name of NOT_FORWARDED)
        if (await fs.stat(`${base}/${name}`)) skipped.push(`${base}/${name}`)
    }
  }
  return { rules, skills, skipped }
}

async function writeSessionPlugin(
  /** @type {string} */ pluginDir,
  /** @type {readonly import("berth").Asset[]} */ skills,
  /** @type {Readonly<Record<string, unknown>>} */ mcp
) {
  await fs.mkdir(`${pluginDir}/skills`)
  await fs.writeText(`${pluginDir}/plugin.json`, '{"name": "berth"}\n')
  for (const skill of skills)
    await fs.symlink(skill.path, `${pluginDir}/skills/${skill.name}`)
  /** @type {Record<string, unknown>} */
  const servers = {}
  for (const [id, spec] of Object.entries(mcp)) {
    servers[id] = Object.fromEntries(
      Object.entries(/** @type {object} */ (spec)).filter(
        ([key]) => !DOC_KEYS.has(key)
      )
    )
  }
  if (Object.keys(servers).length) {
    await fs.writeText(
      `${pluginDir}/mcp_config.json`,
      JSON.stringify({ mcpServers: servers }, null, 2) + "\n",
      { mode: 0o600 }
    )
  }
}

// JSON 字符串即合法的 YAML 双引号标量，路径里的空格、冒号不必另行转义
const yamlList = (/** @type {string} */ key, /** @type {unknown[]} */ items) =>
  items.length
    ? [`${key}:`, ...items.map((item) => `  - ${JSON.stringify(String(item))}`)]
    : []

function buildAgentMd(
  /** @type {string} */ name,
  /** @type {string} */ title,
  /** @type {string | null} */ prompt,
  /** @type {string | null} */ memoryText,
  /** @type {string | null} */ remoteEnvFact,
  /** @type {{plugins: string[], rules: string[], skills: string[]}} */ lists
) {
  const lines = [
    "---",
    `name: ${name}`,
    `description: ${JSON.stringify(title)}`,
    "mainAgent: true",
    "inheritCustomizations: false",
    "inheritMcp: false",
    ...yamlList("tools", TOOLS),
    ...yamlList("plugins", lists.plugins),
    ...yamlList("rules", lists.rules),
    ...yamlList("skills", lists.skills),
    "---",
    "",
    `# ${title}`,
    "",
  ]
  const body = [prompt, memoryText, remoteEnvFact].filter(Boolean).join("\n\n")
  if (body) lines.push(body)
  return lines.join("\n")
}

/**
 * 进程被强杀或终端关闭时 finally 不执行；按名字尾部 pid 清掉宿主已不在的会话 agent。
 * 群组 ACP 成员的 agent（`…-acp<pid>`，不走 pid 判断）是指向 ctx.paths.tmp 的软链：运行时删掉 tmp 后悬空，按悬空清。
 */
async function sweepStaleAgents() {
  for (const name of await listOrEmpty(AGY_AGENTS_HOME)) {
    if (!/^berth-.*-/.test(name)) continue
    if (!(await fs.stat(`${AGY_AGENTS_HOME}/${name}`))) {
      await fs.remove(`${AGY_AGENTS_HOME}/${name}`).catch(() => {})
      continue
    }
    const pid = name.slice(name.lastIndexOf("-") + 1)
    if (!/^\d+$/.test(pid)) continue
    if (!(await process.alive(Number(pid))))
      await fs.remove(`${AGY_AGENTS_HOME}/${name}`).catch(() => {})
  }
}

/** 会话标题写进终端标题，只对本次会话生效；用户自配过标题、或 agy 还没有 `--settings` 时不加。 */
async function titleArgs() {
  const settings = (await fs.stat(AGY_SETTINGS))
    ? JSON.parse(await fs.readText(AGY_SETTINGS))
    : {}
  if (settings.title || settings.terminalTitle) return []
  const help = await process.exec("agy", ["--help"], { timeoutMs: 3000 })
  if (!`${help.stdout}${help.stderr}`.includes("--settings")) return []
  const title = { type: "command", command: TITLE }
  return ["--settings", JSON.stringify({ title })]
}

/** 用户未自配 statusLine 时写入全局：不经 Berth 启动的会话也要更新用量快照。旧版 python 状态栏换成新命令。 */
async function ensureStatusline() {
  const settings = (await fs.stat(AGY_SETTINGS))
    ? JSON.parse(await fs.readText(AGY_SETTINGS))
    : {}
  const command = settings.statusLine?.command
  if (command && !String(command).includes("tools/agy/private/statusline.py"))
    return
  settings.statusLine = { type: "command", command: STATUSLINE, enabled: true }
  await fs.writeText(AGY_SETTINGS, JSON.stringify(settings, null, 2) + "\n")
}

/** 每项资产的实际结果和没转发 / 没隔离的内容进启动清单；旧宿主没有 report。 */
function reportAssets(
  /** @type {import("berth").LaunchContext} */ ctx,
  /** @type {string[]} */ skipped,
  /** @type {import("berth").LaunchContext["memory"]} */ memory
) {
  /** @type {import("berth").ReportItem[]} */
  const items = [
    ...(ctx.assets?.prompt ?? []).map((asset) => ({
      kind: "prompt",
      id: asset.name,
      status: /** @type {const} */ ("converted"),
      reason: "写进会话 agent.md 正文，追加在默认系统提示词之后",
    })),
    ...(ctx.assets?.skills ?? []).map((asset) => ({
      kind: "skills",
      id: asset.name,
      status: /** @type {const} */ ("converted"),
      reason: "打进会话插件 skills/",
    })),
    ...(ctx.assets?.mcp ?? []).map((asset) => ({
      kind: "mcp",
      id: asset.name,
      status: /** @type {const} */ ("converted"),
      reason: "打进会话插件 mcp_config.json",
    })),
    ...(memory
      ? [
          {
            kind: "memory",
            id: memory.name,
            status: /** @type {const} */ ("applied"),
            reason: memory.text
              ? "索引写进会话 agent.md 正文"
              : "还没有记忆，索引为空",
            // 还没有记忆时索引不存在，不给打不开的路径。
            source: memory.text ? memory.source : undefined,
          },
        ]
      : []),
    ...(ctx.assets?.plugins ?? []).map((asset) => ({
      kind: "plugins",
      id: asset.name,
      status: /** @type {const} */ ("skipped"),
      reason: "agy 没有原生插件格式",
    })),
    ...skipped.map((path) => ({
      kind: "project-config",
      id: path,
      status: /** @type {const} */ ("skipped"),
      reason: "自定义 agent 不继承项目级配置，没有转发",
    })),
  ]
  if (ctx.expert)
    items.push({
      kind: "native-memory",
      id: "~/.gemini/antigravity-cli/knowledge",
      status: "kept",
      reason: "agy 没有会话级开关，无法隔离",
    })
  ctx.report?.(items)
}

/**
 * 会话级本机用量上报：只收统计数字；用 ANTIGRAVITY_ 前缀的变量，不影响 agy 里再起的其他程序。
 * @returns {Record<string, string>}
 */
function telemetryEnv(/** @type {import("berth").LaunchContext} */ ctx) {
  const telemetry = ctx.telemetry
  if (!telemetry?.endpoint || !telemetry.token) return {}
  return {
    ANTIGRAVITY_OTEL_ENABLED: "1",
    ANTIGRAVITY_OTEL_LOGS_EXPORTER: "otlp",
    ANTIGRAVITY_OTEL_TRACES_EXPORTER: "none",
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/protobuf",
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: telemetry.endpoint,
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_LOGS_INSECURE: "true",
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_LOGS_HEADERS: [
      `Authorization=Bearer ${telemetry.token}`,
      `x-berth-provider=${telemetry.provider}`,
      `x-berth-agent=${telemetry.agent || "agy"}`,
    ].join(","),
  }
}

/** launch 与 acp 共用的装配：会话插件（专家 skills / MCP）、项目定制、写 agent.md 并记录计划。 */
async function writeAgent(
  /** @type {import("berth").LaunchContext} */ ctx,
  /** @type {string} */ agentName,
  /** @type {string} */ agentDir
) {
  const expert = ctx.expert
  const { rules, skills, skipped } = await projectCustomizations(ctx.paths.cwd)
  const expertSkills = expert?.skills ?? []
  /** @type {string[]} */
  const plugins = []
  // 含 Berth 自己的；旧宿主只有专家的。
  const mcp = ctx.mcp ?? expert?.mcp ?? {}
  if (expertSkills.length || Object.keys(mcp).length) {
    plugins.push(`${ctx.paths.tmp}/berth`)
    await writeSessionPlugin(plugins[0], expertSkills, mcp)
  }
  const memory = ctx.memory
  const remoteEnvFact = ctx.remoteEnv
    ? `Target environment: ${ctx.remoteEnv.targetOs}/${ctx.remoteEnv.targetArch} (${ctx.remoteEnv.targetShell})`
    : null
  await fs.writeText(
    `${agentDir}/agent.md`,
    buildAgentMd(
      agentName,
      expert ? expert.name : "Berth",
      expert ? expert.prompt : null,
      memory?.text ?? null,
      remoteEnvFact,
      { plugins, rules, skills }
    )
  )
  ctx.plan({
    expert: expert?.id ?? null,
    agent: agentName,
    skills: expertSkills.map((skill) => skill.name),
    mcp: Object.keys(mcp).sort(),
    projectRules: rules,
    projectSkills: skills.map((path) => path.slice(path.lastIndexOf("/") + 1)),
    projectNotForwarded: skipped,
  })
  reportAssets(ctx, skipped, memory)
}

/** @type {import("berth").AgentHooks} */
export default {
  args(inputs) {
    const args = []
    const mode = inputs.mode
    if (mode !== undefined) args.push(...MODES[String(mode)])
    if ("effort" in inputs) args.push("--effort", String(inputs.effort))
    // 只有明确选择开启沙箱，且不是绕过权限模式时，才添加沙盒参数
    if (inputs.sandbox === "on" && mode !== "bypass") args.push("--sandbox")
    return args
  },

  async launch(ctx) {
    try {
      await ensureStatusline()
    } catch (error) {
      console.error(
        `agy statusLine skipped: ${error instanceof Error ? error.message : error}`
      )
    }
    /** @type {string[]} */
    let title = []
    try {
      title = await titleArgs()
    } catch (error) {
      console.error(
        `agy title skipped: ${error instanceof Error ? error.message : error}`
      )
    }
    await sweepStaleAgents()
    // 每个会话独占一个 agent 名，并发启动同一专家时互不删除对方的 agent.md
    const agentName = `berth-${ctx.expert?.id ?? "default"}-${process.pid}`
    const agentDir = `${AGY_AGENTS_HOME}/${agentName}`
    await fs.mkdir(agentDir)
    try {
      await writeAgent(ctx, agentName, agentDir)
      return await process.run(
        "agy",
        ["--agent", agentName, ...title, ...ctx.args],
        { env: telemetryEnv(ctx) }
      )
    } finally {
      await fs.remove(agentDir).catch(() => {})
    }
  },

  async acp(ctx) {
    const agy = await process.which("agy")
    if (!agy)
      throw new Error("找不到 agy，先在设置 → 工具里安装 Antigravity CLI")
    await sweepStaleAgents()
    // agent.md 放在 ctx.paths.tmp（活到适配器退出），agents 目录里只放指向它的软链。
    const agentName = `berth-${ctx.expert?.id ?? "default"}-acp${process.pid}`
    const agentDir = `${ctx.paths.tmp}/agent`
    await fs.mkdir(agentDir)
    await writeAgent(ctx, agentName, agentDir)
    await fs.symlink(agentDir, `${AGY_AGENTS_HOME}/${agentName}`)
    const inputs = ctx.inputs
    const args = ["acp", "--agent", agentName]
    // agy acp 没有 --mode / --effort：只有跳过审批与沙箱能在启动时给，其余模式在会话里切。
    if (inputs.mode === "bypass") args.push("--dangerously-skip-permissions")
    else if (inputs.sandbox === "on") args.push("--sandbox")
    return {
      argv: [agy, ...args],
      env: telemetryEnv(ctx),
      // agy 1.5.17 在 session/new 时连上客户端给的 MCP 并读取 tools/list（实测）。
      delegation: true,
    }
  },
}
