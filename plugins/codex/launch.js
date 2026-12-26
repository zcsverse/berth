// @ts-check
/// <reference path="../berth-plugin.d.ts" />
// 按启动栏选择启动 Codex CLI。
//
// 选不选专家、官方还是自定义服务商，都走同一个隔离的会话 CODEX_HOME（`~/.berth-codex-session-*`）：
// 用户目录里的运行状态（登录、历史、会话）软链进来；指令、skills、插件、MCP、hooks 只用 Berth 组装的。

const MARKETPLACE = "berth-expert"
const PROFILE = "berth-expert"
// 不软链进会话目录：这些由 Berth 按会话重新生成，或会把用户级指令 / 插件带进来。
const EXCLUDED = new Set([
  ".claude",
  "AGENTS.md",
  "app-server-control",
  "config.toml",
  "hooks.json",
  "models_cache.json",
  "plugins",
  "rules",
  "skills",
])
// 选了专家时不软链：原生记忆按用户共用，项目内容会混进专家。
const isNativeMemory = (/** @type {string} */ name) =>
  name === "memories" || /^memories_\d+\.sqlite/.test(name)
// 已知的运行状态，软链进会话没有上下文影响；其余条目在启动清单里报 unknown，CLI 升级新增的目录能被看到。
const KNOWN_STATE = new Set([
  ".personality_migration",
  ".sandbox_migration",
  ".sqlite-maintenance.lock",
  ".tmp",
  "app-server-daemon",
  "attachments",
  "auth.json",
  "cache",
  "cc-switch-model-catalog.json",
  "history.jsonl",
  "installation_id",
  "log",
  "mcp-oauth-locks",
  "packages",
  "session_index.jsonl",
  "sessions",
  "shell_snapshots",
  "thread-writer-locks",
  "tmp",
  "tui-thread-reference-capabilities",
  "version.json",
  "work",
])
const isKnownState = (/** @type {string} */ name) =>
  KNOWN_STATE.has(name) ||
  /^(goals|logs|queue|state|thread_history)_\d+\.sqlite/.test(name)
// Codex hook 事件 → Berth hook 事件。
/** @type {Record<string, "session-start" | "turn-start" | "turn-end" | "attention" | "idle">} */
const BERTH_HOOKS = {
  SessionStart: "session-start",
  UserPromptSubmit: "turn-start",
  Stop: "turn-end",
  PermissionRequest: "attention",
  Interrupt: "idle",
}
const TRUST_QUERY_TIMEOUT_MS = 10_000
// 启动栏 sandbox → codex-acp 的模式 id（群组 ACP 模式）。
/** @type {Record<string, string>} */
const ACP_MODES = {
  "read-only": "read-only",
  "workspace-write": "workspace-write",
  "auto-review": "agent",
  "danger-full-access": "agent-full-access",
  "bypass-all": "agent-full-access",
}

const { fs, data, process } = berth

/** optionsFrom 类输入（model / session / prompt）：非空字符串，去首尾空白。 */
function textInput(
  /** @type {import("berth").LaunchInputs} */ inputs,
  /** @type {string} */ key
) {
  const value = inputs[key]
  if (value === undefined) return null
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${key} must be a non-empty string`)
  return value.trim()
}

const withV1 = (/** @type {string} */ url) =>
  url.endsWith("/v1") ? url : `${url}/v1`
const userCodexHome = (/** @type {import("berth").LaunchContext} */ ctx) =>
  berth.env.vars.CODEX_HOME || `${ctx.paths.home}/.codex`
/** sh 单引号转义。 */
const shellQuote = (/** @type {string} */ text) =>
  `'${text.replace(/'/g, `'\\''`)}'`
const readJson = async (/** @type {string} */ path) =>
  JSON.parse(await fs.readText(path))

/** @returns {Promise<Record<string, any>>} */
async function readConfig(/** @type {string} */ home) {
  const path = `${home}/config.toml`
  return (await fs.stat(path)) ? data.parseToml(await fs.readText(path)) : {}
}

async function writeConfig(
  /** @type {string} */ home,
  /** @type {Record<string, any>} */ config
) {
  await fs.writeText(`${home}/config.toml`, await data.stringifyToml(config))
}

/** 插件清单里的 name；version 必须能当路径段（codex plugin add 用它建目录）。 */
async function pluginName(/** @type {import("berth").Asset} */ plugin) {
  const root = await fs.resolve(plugin.path)
  const manifestPath = await fs.resolve(
    `${plugin.path}/.codex-plugin/plugin.json`
  )
  if (!manifestPath.startsWith(`${root}/`))
    throw new Error(`Codex plugin manifest escapes ${plugin.name}`)
  const manifest = await readJson(manifestPath)
  const name = manifest?.name
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(name)) {
    throw new Error(`plugins.${plugin.name}.name must be a safe asset id`)
  }
  const version = manifest.version
  if (
    typeof version !== "string" ||
    !version ||
    version === "." ||
    version === ".." ||
    /[/\\]/.test(version)
  ) {
    throw new Error(
      `plugins.${plugin.name}.version must be a safe path component`
    )
  }
  return name
}

/** 选中的本地插件做成会话里的原生 Codex marketplace；返回 `<name>@berth-expert`。 */
async function prepareMarketplace(
  /** @type {string} */ home,
  /** @type {Record<string, any>} */ config,
  /** @type {readonly import("berth").Asset[]} */ plugins
) {
  if (!plugins.length) return []
  const root = `${home}/berth-plugin-marketplace`
  await fs.mkdir(`${root}/plugins`)
  const selected = []
  const entries = []
  const seen = new Set()
  for (const plugin of plugins) {
    const name = await pluginName(plugin)
    if (seen.has(name)) throw new Error(`duplicate Codex plugin name: ${name}`)
    seen.add(name)
    selected.push(`${name}@${MARKETPLACE}`)
    await fs.symlink(plugin.path, `${root}/plugins/${name}`)
    entries.push({
      name,
      source: { source: "local", path: `./plugins/${name}` },
      policy: { installation: "AVAILABLE", authentication: "ON_USE" },
      category: "Developer Tools",
    })
  }
  const catalog = {
    name: MARKETPLACE,
    interface: { displayName: "Berth Expert" },
    plugins: entries,
  }
  await fs.writeText(
    `${root}/.agents/plugins/marketplace.json`,
    JSON.stringify(catalog, null, 2) + "\n"
  )
  ;(config.marketplaces ??= {})[MARKETPLACE] = {
    source_type: "local",
    source: root,
  }
  return selected
}

/**
 * 软链运行状态、去掉用户级 MCP 的 config.toml、专家 skills、插件 marketplace；派发的 worker 预先信任目录。
 * ACP 模式不软链 state 库：库里记的 rollout 路径是 `<会话 CODEX_HOME>/sessions/…`，会话目录删掉后
 * app-server 按 id 恢复（session/load）就找不到；会话目录里新建的库没有这条，Codex 改为扫 sessions/ 找到它。
 */
async function prepareSessionHome(
  /** @type {import("berth").LaunchContext} */ ctx,
  /** @type {string} */ home,
  /** @type {boolean} */ terminal
) {
  const source = userCodexHome(ctx)
  const names = (await fs.stat(source)) ? await fs.list(source) : []
  for (const name of names) {
    if (
      !EXCLUDED.has(name) &&
      !name.startsWith("berth-expert-") &&
      !(ctx.expert && isNativeMemory(name)) &&
      (terminal || !/^state_\d+\.sqlite/.test(name))
    )
      await fs.symlink(`${source}/${name}`, `${home}/${name}`)
  }
  const config = await readConfig(source)
  delete config.mcp_servers // 隔离：用户级 MCP 不进会话
  if (await fs.stat(`${source}/models_cache.json`))
    await fs.symlink(`${source}/models_cache.json`, `${home}/models_cache.json`)
  await fs.mkdir(`${home}/skills`)
  for (const skill of ctx.expert?.skills ?? [])
    await fs.symlink(skill.path, `${home}/skills/${skill.name}`)
  const selected = await prepareMarketplace(
    home,
    config,
    ctx.expert?.plugins ?? []
  )
  // 定时待办与派发的 worker（带 `-- <prompt>`）没人点确认：视为信任，跳过 trust 询问框；用户已对该目录做过决定就尊重它。
  if (ctx.unattended || ctx.args.includes("--")) {
    const projects = (config.projects ??= {})
    projects[ctx.paths.cwd] ??= { trust_level: "trusted" }
  }
  // 会话级本机 OTLP 日志上报：只推纯 token 统计，显式关闭 prompt 内容记录，不改用户全局配置。
  if (ctx.telemetry?.endpoint && ctx.telemetry?.token) {
    config.otel = {
      ...(config.otel && typeof config.otel === "object" ? config.otel : {}),
      log_user_prompt: false,
      exporter: {
        "otlp-http": {
          endpoint: ctx.telemetry.endpoint,
          protocol: "json",
          headers: {
            Authorization: `Bearer ${ctx.telemetry.token}`,
          },
        },
      },
    }
  }
  await writeConfig(home, config)
  return selected
}

/** 问 Codex 自己（app-server `hooks/list`）这些 hook 的信任键与哈希；失败返回空，hook 不生效但不挡启动。 */
async function trustedHooks(
  /** @type {string} */ hooksPath,
  /** @type {Record<string, string>} */ env,
  /** @type {string} */ cwd
) {
  let session
  try {
    session = await process.open("codex", ["app-server"], { env })
  } catch {
    return []
  }
  try {
    const messages = [
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "berth", version: "0" } },
      },
      { method: "initialized" },
      { id: 2, method: "hooks/list", params: { cwds: [cwd] } },
    ]
    // app-server 读到 EOF 就退出、不答：stdin 保持打开，等到答复或超时。
    await session.write(
      messages
        .map((message) => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
        .join("")
    )
    const deadline = Date.now() + TRUST_QUERY_TIMEOUT_MS
    while (Date.now() < deadline) {
      const line = await session.readLine({
        timeoutMs: Math.max(1, deadline - Date.now()),
      })
      if (line === null) return []
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message?.id !== 2) continue
      return (message.result?.data ?? [])
        .flatMap((/** @type {any} */ entry) => entry.hooks ?? [])
        .filter((/** @type {any} */ hook) => hook.sourcePath === hooksPath)
        .map((/** @type {any} */ hook) => [hook.key, hook.currentHash])
    }
    return []
  } catch {
    return []
  } finally {
    await session.close()
  }
}

/**
 * Berth hook 写进会话 hooks.json，返回只信任这几条的配置。不用 --dangerously-bypass-hook-trust：它连项目层 hook 一起放行。
 * 信任要放进 profile，不放 config.toml：Codex 在工具里再跑的 `codex` 继承同一个 CODEX_HOME 但没有 --profile，
 * 否则它也会上报，把这个终端的会话和状态换成它自己的。
 */
async function writeBerthHooks(
  /** @type {import("berth").LaunchContext} */ ctx,
  /** @type {string} */ home,
  /** @type {Record<string, string>} */ env
) {
  const hooksPath = `${home}/hooks.json`
  const hooks = Object.fromEntries(
    Object.entries(BERTH_HOOKS).map(([event, name]) => [
      event,
      [{ hooks: [{ type: "command", command: ctx.hookCommand(name) }] }],
    ])
  )
  await fs.writeText(hooksPath, JSON.stringify({ hooks }, null, 2) + "\n")
  const trusted = await trustedHooks(hooksPath, env, ctx.paths.cwd)
  if (!trusted.length) {
    console.error(
      "launch: codex hook trust query failed; this terminal will not join the Berth group"
    )
    return null
  }
  return {
    state: Object.fromEntries(
      trusted.map((/** @type {[string, string]} */ [key, digest]) => [
        key,
        { trusted_hash: digest },
      ])
    ),
  }
}

/** 选中的本地插件装进一次性 CODEX_HOME。 */
async function installPlugins(
  /** @type {string[]} */ selected,
  /** @type {Record<string, string>} */ env
) {
  for (const id of selected) {
    const result = await process.exec(
      "codex",
      ["plugin", "add", id, "--json"],
      { env }
    )
    if (result.code !== 0)
      throw new Error(
        `failed to prepare Codex plugin ${id}: ${(result.stderr || result.stdout).trim()}`
      )
  }
}

/**
 * 会话专属的指令与 profile。未选专家时也写：用户级插件同样按 profile 关闭；没有专家提示词时
 * 不写 model_instructions_file，保留 Codex 默认指令。
 */
async function writeProfile(
  /** @type {import("berth").LaunchContext} */ ctx,
  /** @type {string} */ home,
  /** @type {string[]} */ selected,
  /** @type {Record<string, any> | null} */ hooks
) {
  /** @type {Record<string, any>} */
  const profile = {}
  if (hooks) profile.hooks = hooks
  const prompt = ctx.expert?.prompt
  if (prompt && prompt.trim()) {
    const path = `${home}/berth-expert-instructions.md`
    await fs.writeText(path, prompt, { mode: 0o600 })
    profile.model_instructions_file = path
  }
  // 专家记忆索引与远程目标环境事实：developer_instructions 追加，不替换 Codex 默认指令。
  const memory = ctx.memory
  const remoteEnvFact = ctx.remoteEnv
    ? `Target environment: ${ctx.remoteEnv.targetOs}/${ctx.remoteEnv.targetArch} (${ctx.remoteEnv.targetShell})`
    : null
  const developer = [memory?.text, remoteEnvFact].filter(Boolean).join("\n\n")
  if (developer) profile.developer_instructions = developer
  // 透明远程工作环境：关闭本地 bwrap/seatbelt 沙箱，避免阻断本机 berth-remote-exec 回环代理连接。
  if (ctx.remoteEnv) {
    profile.sandbox_mode = "danger-full-access"
  }
  const configured = Object.keys((await readConfig(home)).plugins ?? {})
  const plugins = [...new Set([...configured, ...selected])].sort()
  if (plugins.length)
    profile.plugins = Object.fromEntries(
      plugins.map((id) => [id, { enabled: selected.includes(id) }])
    )
  const servers = Object.entries(sessionMcp(ctx))
  if (servers.length) {
    profile.mcp_servers = Object.fromEntries(
      servers.map(([name, /** @type {any} */ spec]) => {
        /** @type {Record<string, unknown>} */
        const server = {}
        for (const key of ["command", "args", "url"])
          if (key in spec) server[key] = spec[key]
        if (spec.env && Object.keys(spec.env).length) server.env = spec.env
        if (spec.headers && Object.keys(spec.headers).length)
          server.http_headers = spec.headers
        // Codex 只给 MCP 传 HOME、PATH 等几个变量；Berth 自己的靠 BERTH_* 认数据目录、窗口和所在终端。
        if (name === "berth")
          server.env_vars = [
            ...Object.keys(berth.env.vars).filter((key) =>
              key.startsWith("BERTH")
            ),
            // 群成员的运行时在本脚本之后才设。
            "BERTH_MEMBER_STATE",
          ]
        return [name, server]
      })
    )
  }
  await fs.writeText(
    `${home}/${PROFILE}.config.toml`,
    await data.stringifyToml(profile),
    { mode: 0o600 }
  )
  return PROFILE
}

function firstListed(/** @type {any} */ models) {
  const list = Array.isArray(models) ? models : models?.models
  if (!Array.isArray(list)) return null
  const item =
    list.find(
      (entry) =>
        entry && typeof entry === "object" && entry.visibility === "list"
    ) ?? list[0]
  return item && typeof item === "object" ? structuredCloneJson(item) : null
}

const structuredCloneJson = (/** @type {unknown} */ value) =>
  JSON.parse(JSON.stringify(value))

/**
 * 复制一份真实的 Codex ModelInfo 当模板。先读用户缓存（codex 运行时自动刷新）；新设备没有缓存时
 * 用 `codex debug models`（离线可用、字段与已安装版本一致，但约 5 秒，只作兜底）。
 */
async function catalogTemplate(
  /** @type {import("berth").LaunchContext} */ ctx
) {
  const home = userCodexHome(ctx)
  for (const path of [
    `${home}/cc-switch-model-catalog.json`,
    `${home}/models_cache.json`,
  ]) {
    if ((await fs.stat(path))?.kind !== "file") continue
    const template = firstListed(await readJson(path))
    if (template) return template
  }
  const result = await process.exec("codex", ["debug", "models"], {})
  const template =
    result.code === 0 ? firstListed(JSON.parse(result.stdout)) : null
  if (!template)
    throw new Error(
      "cannot build Codex model catalog: no cache and `codex debug models` failed"
    )
  return template
}

/**
 * 服务商模型替换 TUI 的模型列表：config 的 model_catalog_json + 会话里的 models_cache.json。
 * Codex `/model` 读的是 `$CODEX_HOME/models_cache.json`，会话目录若一直软链用户那份官方缓存，选单就只有官方模型。
 */
async function writeProviderCatalog(
  /** @type {import("berth").LaunchContext} */ ctx,
  /** @type {string} */ home
) {
  const models = ctx.provider?.models ?? []
  if (!models.length) return null
  const template = await catalogTemplate(ctx)
  const entries = models.map((model, index) => ({
    ...structuredCloneJson(template),
    slug: model.id,
    display_name: model.id,
    description: model.id,
    name: model.id,
    model: model.id,
    visibility: "list",
    supported_in_api: true,
    priority: index,
    upgrade: null,
  }))
  const catalogPath = `${home}/berth-model-catalog.json`
  await fs.writeText(
    catalogPath,
    JSON.stringify({ models: entries }, null, 2) + "\n",
    { mode: 0o600 }
  )
  /** @type {Record<string, unknown>} */
  let cache = {}
  const source = `${ctx.paths.home}/.codex/models_cache.json`
  if ((await fs.stat(source))?.kind === "file") {
    try {
      const parsed = await readJson(source)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        cache = parsed
    } catch {}
  }
  cache.models = entries
  // 会话里的 models_cache.json 先是指向用户缓存的软链；writeText 原子改名替换的是链接本身，不会写回用户缓存。
  await fs.writeText(
    `${home}/models_cache.json`,
    JSON.stringify(cache) + "\n",
    { mode: 0o600 }
  )
  return catalogPath
}

const hasModelArg = (/** @type {string[]} */ args) =>
  args.some(
    (arg) => arg === "-m" || arg === "--model" || arg.startsWith("model=")
  )

/** 服务商：`-c` 定义 `berth` provider，Key 只进 codex 子进程环境（env_key）。 */
function providerOverrides(
  /** @type {import("berth").Provider | null} */ provider
) {
  if (!provider) return { args: [], env: {} }
  const { baseUrl, apiKey } = provider.endpoint("chat")
  const args = [
    "-c",
    "model_provider=berth",
    "-c",
    "model_providers.berth.name=berth",
    "-c",
    `model_providers.berth.base_url=${withV1(baseUrl)}`,
    "-c",
    "model_providers.berth.env_key=BERTH_CODEX_API_KEY",
  ]
  // 中转站的模型名 Codex 不认识，上下文长度靠设置页填写（自动压缩据此判断）；Codex 没有最长输出项。
  const model =
    provider.models.find((row) => row.id === provider.model) ??
    provider.models[0]
  if (model?.contextWindow)
    args.push("-c", `model_context_window=${model.contextWindow}`)
  return { args, env: { BERTH_CODEX_API_KEY: apiKey } }
}

/** 终端被关闭时宿主直接结束进程，finally 不执行：按目录名里的 pid 清掉进程已不在的旧会话目录。 */
async function sweepStaleSessions(
  /** @type {string} */ home,
  /** @type {string} */ prefix
) {
  for (const name of await fs.list(home)) {
    const pid = name.startsWith(prefix)
      ? /^(\d+)-\d+$/.exec(name.slice(prefix.length))?.[1]
      : undefined
    if (pid && !(await process.alive(Number(pid))))
      await fs.remove(`${home}/${name}`).catch(() => {})
  }
}

/** 本次会话要挂的 MCP（含 Berth 自己的）；旧宿主只有专家的。 */
const sessionMcp = (/** @type {import("berth").LaunchContext} */ ctx) =>
  ctx.mcp ?? ctx.expert?.mcp ?? {}

/** 每项资产的实际结果和未识别的目录进启动清单；旧宿主没有 report。 */
async function reportAssets(/** @type {import("berth").LaunchContext} */ ctx) {
  const memory = ctx.memory
  const native = new Set(ctx.expert?.plugins.map((plugin) => plugin.name))
  const source = userCodexHome(ctx)
  const names = (await fs.stat(source)) ? await fs.list(source) : []
  /** @type {import("berth").ReportItem[]} */
  const items = [
    ...(ctx.assets?.prompt ?? []).map((asset) => ({
      kind: "prompt",
      id: asset.name,
      status: /** @type {const} */ ("applied"),
      reason: "model_instructions_file，替换 Codex 默认指令",
    })),
    ...(ctx.assets?.skills ?? []).map((asset) => ({
      kind: "skills",
      id: asset.name,
      status: /** @type {const} */ ("applied"),
      reason: "会话目录 skills/",
    })),
    ...(ctx.assets?.mcp ?? []).map((asset) => ({
      kind: "mcp",
      id: asset.name,
      status: /** @type {const} */ ("converted"),
      reason: "profile 的 mcp_servers",
    })),
    ...(ctx.assets?.plugins ?? []).map((asset) =>
      native.has(asset.name)
        ? {
            kind: "plugins",
            id: asset.name,
            status: /** @type {const} */ ("applied"),
            reason: "会话 marketplace",
          }
        : {
            kind: "plugins",
            id: asset.name,
            status: /** @type {const} */ ("skipped"),
            reason: "没有 .codex-plugin/plugin.json",
          }
    ),
    ...(memory
      ? [
          {
            kind: "memory",
            id: memory.name,
            status: /** @type {const} */ ("applied"),
            reason: memory.text
              ? "索引追加进 developer_instructions"
              : "还没有记忆，索引为空",
            // 还没有记忆时索引不存在，不给打不开的路径。
            source: memory.text ? memory.source : undefined,
          },
        ]
      : []),
    ...(ctx.expert
      ? names.filter(isNativeMemory).map((name) => ({
          kind: "native-memory",
          id: name,
          status: /** @type {const} */ ("isolated"),
          reason: "不进会话目录，原文件保留",
        }))
      : []),
    ...names
      .filter(
        (name) =>
          !EXCLUDED.has(name) &&
          !name.startsWith("berth-expert-") &&
          !isNativeMemory(name) &&
          !isKnownState(name)
      )
      .map((name) => ({
        kind: "native-dir",
        id: name,
        status: /** @type {const} */ ("unknown"),
        reason: "未识别，已软链进会话",
      })),
  ]
  ctx.report?.(items)
}

/** profile 的各项并进会话 config.toml（表按键合并），返回空参数。 */
async function mergeProfile(
  /** @type {string} */ home,
  /** @type {string} */ profile
) {
  const path = `${home}/${profile}.config.toml`
  const overlay = await data.parseToml(await fs.readText(path))
  const config = await readConfig(home)
  for (const [key, value] of Object.entries(overlay))
    config[key] =
      value && typeof value === "object" && !Array.isArray(value)
        ? { ...config[key], ...value }
        : value
  await writeConfig(home, config)
  await fs.remove(path)
  return []
}

/** launch 与 acp 共用的装配：在 home 里组装会话 CODEX_HOME，返回 codex 全局参数与环境。 */
async function assemble(
  /** @type {import("berth").LaunchContext} */ ctx,
  /** @type {string} */ home,
  /** @type {boolean} */ terminal
) {
  const provider = providerOverrides(ctx.provider)
  const expert = ctx.expert
  ctx.plan({
    expert: expert?.id ?? null,
    skills: expert ? expert.skills.map((skill) => skill.name) : [],
    mcp: Object.keys(sessionMcp(ctx)),
  })
  const selected = await prepareSessionHome(ctx, home, terminal)
  const catalogPath = await writeProviderCatalog(ctx, home)
  const env = { ...provider.env, CODEX_HOME: home }
  if (ctx.telemetry?.provider) {
    const attrs = [
      berth.env.vars.OTEL_RESOURCE_ATTRIBUTES,
      `berth.provider=${ctx.telemetry.provider}`,
      `berth.agent=${ctx.telemetry.agent || "codex"}`,
    ]
      .filter(Boolean)
      .join(",")
    env.OTEL_RESOURCE_ATTRIBUTES = attrs
  }
  await installPlugins(selected, env)
  // 终端状态 hook 只给终端会话；群组 ACP 成员的状态由运行时直接收发。
  const hooks = terminal ? await writeBerthHooks(ctx, home, env) : null
  const profile = await writeProfile(ctx, home, selected, hooks)
  await reportAssets(ctx)
  const args = [
    // app-server 不接受 --profile：ACP 模式把 profile 合并进会话 config.toml（会话目录本就只给这一次用）。
    ...(terminal ? ["--profile", profile] : await mergeProfile(home, profile)),
    // 启动阻塞框：Update 框的 Enter = npm install -g；只关本会话。不涉及信任，手动启动也关。
    "-c",
    "check_for_update_on_startup=false",
    ...provider.args,
  ]
  if (catalogPath) {
    args.push("-c", `model_catalog_json=${catalogPath}`)
    const fallback = ctx.provider?.models[0]?.id
    if (terminal && !hasModelArg(ctx.args) && fallback)
      args.push("-m", fallback)
  }
  return { args, env }
}

/** @type {import("berth").AgentHooks} */
export default {
  args(inputs) {
    const args = []
    const session = textInput(inputs, "session")
    if (session) args.push("resume", session)
    const sandbox = inputs.sandbox
    if (sandbox === "bypass-all")
      args.push("--dangerously-bypass-approvals-and-sandbox")
    else if (sandbox === "auto-review") args.push("--approve-for-me")
    else if (sandbox !== undefined) args.push("--sandbox", String(sandbox))
    const model = textInput(inputs, "model")
    if (model) args.push("-m", model)
    // promptInput：派发的任务作为初始 prompt，进入交互会话后立即执行（`codex [PROMPT]` / `codex resume <id> [PROMPT]`）。
    const prompt = textInput(inputs, "prompt")
    if (prompt) args.push("--", prompt)
    return args
  },

  async isNativePlugin(dir) {
    return (await fs.stat(`${dir}/.codex-plugin/plugin.json`))?.kind === "file"
  },

  async launch(ctx) {
    await sweepStaleSessions(ctx.paths.home, ".berth-codex-session-")
    const home = `${ctx.paths.home}/.berth-codex-session-${process.pid}-${Date.now()}`
    await fs.mkdir(home, { mode: 0o700 })
    try {
      const { args, env } = await assemble(ctx, home, true)
      args.push(
        // 只在等用户处理时发 OSC 9，termd 记为 attention；回合结束由 hook 报告。默认 unfocused 在 termd 里不触发。
        "-c",
        'tui.notifications=["approval-requested","plan-mode-prompt","async-question"]',
        "-c",
        'tui.notification_condition="always"'
      )
      // 透明远程工作环境：剔除命令行中的 --sandbox / -s 覆盖并强制关闭本地沙箱。
      let passthrough = ctx.args
      if (ctx.remoteEnv) {
        args.push("-c", 'sandbox_mode="danger-full-access"')
        passthrough = []
        for (let i = 0; i < ctx.args.length; i += 1) {
          const arg = ctx.args[i]
          if (arg === "--sandbox" || arg === "-s") {
            i += 1
            continue
          }
          if (arg.startsWith("--sandbox=") || arg === "--approve-for-me")
            continue
          passthrough.push(arg)
        }
      }
      return await process.run("codex", [...args, ...passthrough], { env })
    } finally {
      await fs.remove(home)
    }
  },

  async acp(ctx) {
    const node = await process.which("node")
    if (!node)
      throw new Error("找不到 node：codex-acp 需要 Node.js，先装 Node 再试")
    const codex = await process.which("codex")
    if (!codex) throw new Error("找不到 codex，先在设置 → 工具里安装 Codex CLI")
    // 会话 CODEX_HOME 放在 ctx.paths.tmp：活到适配器退出；会话记录经软链落在用户的 ~/.codex/sessions。
    const home = `${ctx.paths.tmp}/codex-home`
    await fs.mkdir(home, { mode: 0o700 })
    const { args, env } = await assemble(ctx, home, false)
    // app-server 不认 -m：启动栏选的（或服务商的第一个）模型经 config 覆盖给。
    const model = textInput(ctx.inputs, "model") ?? ctx.provider?.models[0]?.id
    if (model) args.push("-c", `model=${JSON.stringify(model)}`)
    // codex-acp 起 `$CODEX_PATH app-server`，不让加参数：经包装脚本带上服务商与模型覆盖。
    const wrap = `${ctx.paths.tmp}/codex-wrap`
    await fs.writeText(
      wrap,
      `#!/bin/sh\nexec ${[codex, ...args].map(shellQuote).join(" ")} "$@"\n`,
      { mode: 0o700 }
    )
    const sandbox = ctx.remoteEnv ? "danger-full-access" : ctx.inputs.sandbox
    return {
      argv: [node, `${ctx.paths.package}/private/acp/codex-acp.mjs`],
      env: {
        ...env,
        CODEX_PATH: wrap,
        // 启动栏的 sandbox → codex-acp 的初始模式；缺省是它的 agent（自动审查）。
        ...(sandbox === undefined
          ? {}
          : { INITIAL_AGENT_MODE: ACP_MODES[String(sandbox)] ?? "agent" }),
        // ChatGPT 登录走用户已有的 auth.json，不弹浏览器登录。
        NO_BROWSER: "1",
      },
      // codex-acp 把 session/new 的 mcpServers 交给 Codex（2.12.0 实测 stdio MCP 可调用）。
      delegation: true,
      // Codex 按审批策略只对越界操作请求确认，不是每个工具调用都问。
      approvesAllTools: false,
      // codex-acp 的 model 配置项的值就是模型 id。
      modelOption: ctx.provider && model ? model : undefined,
    }
  },
}
