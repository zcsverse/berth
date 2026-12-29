// 接入点 agent 的引导模块：宿主数据（__berth_launch）→ 插件钩子 args / isNativePlugin / launch / acp。
// "__BERTH_PLUGIN__" 由宿主替换成插件 launch.js 的绝对路径。
import plugin from "__BERTH_PLUGIN__"

const data = JSON.parse(__berth_launch)
const hooks = plugin ?? {}
const candidates = data.expert ? data.expert.plugins : []
const native = []
for (const candidate of candidates) {
  if (
    typeof hooks.isNativePlugin === "function" &&
    (await hooks.isNativePlugin(candidate.path))
  )
    native.push(candidate)
}
const notes = Object.fromEntries(
  candidates.map((item) => [
    item.name,
    native.includes(item) ? "native" : "skipped",
  ])
)

if (data.mode === "inspect") {
  // 可选钩子：用户打开启动清单时按需运行，只读。没有实现的显示「未验证」。
  const implemented = typeof hooks.inspect === "function"
  const items = implemented
    ? await hooks.inspect(Object.freeze(data.inspect))
    : []
  globalThis.__berth_result = JSON.stringify({ implemented, items })
} else if (data.mode === "plugins") {
  globalThis.__berth_result = JSON.stringify(notes)
} else {
  const acp = data.mode === "acp"
  if (acp && typeof hooks.acp !== "function")
    throw new Error("launch.js has no acp(ctx): this Agent cannot join a group")
  if (!acp && typeof hooks.launch !== "function")
    throw new Error("launch.js must `export default { launch(ctx) }`")
  const extra =
    typeof hooks.args === "function"
      ? await hooks.args(Object.freeze({ ...data.inputs }))
      : []
  const source = data.provider
  const wrap = (source) =>
    Object.freeze({
      id: source.id ?? null,
      name: source.name,
      model: source.model,
      models: Object.freeze(source.models),
      endpoint(...protocols) {
        // 旧档案只有主地址时协议名为 any，最后兜底。
        for (const protocol of [...protocols, "any"]) {
          if (source.endpoints[protocol])
            return Object.freeze({ ...source.endpoints[protocol] })
        }
        const have = Object.keys(source.endpoints).sort().join(", ") || "无"
        throw Object.assign(
          new Error(
            `服务商「${source.name}」没有 ${protocols.join(" / ")} 端点（现有：${have}），请在 设置 → 模型服务商 补上对应端点`
          ),
          { reason: "invalid-params" }
        )
      },
    })
  const provider = source && wrap(source)
  // 群组 ACP 成员：本 Agent 能用的全部服务商（经代理），群里换服务商时会话不必重启；其余启动为空。
  const providers = Object.freeze((source?.providers ?? []).map(wrap))
  // 启动记录：群组成员详情据此显示这个 Agent 带了什么上下文（见 script.rs LAUNCH_RECORD_ENV）。
  const record = (plan) =>
    __berth_launch_record(
      JSON.stringify({
        agent: data.id,
        startedAt: Date.now(),
        cwd: data.paths.cwd,
        inputs: data.inputs,
        expert: data.expert && {
          id: data.expert.id,
          name: data.expert.name,
          promptFile: data.expert.promptFile,
          skills: data.expert.skills.map((skill) => skill.path),
          mcp: Object.keys(data.expert.mcp),
        },
        provider: source && { name: source.name, model: source.model },
        plan,
      })
    )
  const { assets: _, ...expert } = data.expert ?? {}
  const { assets } = data
  // 启动清单：宿主提供了什么、插件报告了什么、哪些没人报告（未处理）。只写名字和路径，不写 MCP 定义与密钥。
  const declared = Object.entries(assets).flatMap(([kind, items]) =>
    items.map((item) => ({ kind, id: item.name, path: item.path }))
  )
  const reports = []
  let planned = null
  const writeManifest = () =>
    __berth_launch_manifest(
      JSON.stringify({
        id: data.manifest.id,
        agent: data.id,
        target: data.manifest.target,
        startedAt: Number(data.manifest.id.split("-")[0]),
        cwd: data.paths.cwd,
        // 给 inspect 核对会话实际配置；会话结束后目录就没了。
        tmp: data.paths.tmp,
        inputs: data.manifest.inputs,
        expert: data.expert && { id: data.expert.id, name: data.expert.name },
        provider: source && { name: source.name, model: source.model },
        prompt: data.expert?.prompt
          ? {
              file: data.expert.promptFile,
              hash: data.manifest.promptHash,
              text: data.expert.prompt,
            }
          : null,
        declared,
        report: reports,
        unhandled: declared
          .filter(
            ({ kind, id }) =>
              !reports.some((item) => item.kind === kind && item.id === id)
          )
          .map(({ kind, id }) => ({ kind, id })),
        plan: planned,
      })
    )
  const ctx = Object.freeze({
    args: [...extra, ...data.passthrough],
    inputs: Object.freeze({ ...data.inputs }),
    expert:
      data.expert &&
      Object.freeze({ ...expert, plugins: Object.freeze(native) }),
    // 按类型分组的全部资产，没选专家时只有 Berth 自己的 MCP（plugins 未按 isNativePlugin 筛）；其余类型来自专家表开放字段。
    assets: Object.freeze(
      Object.fromEntries(
        Object.entries(assets).map(([kind, items]) => [
          kind,
          Object.freeze(items),
        ])
      )
    ),
    // 本次会话要挂的全部 MCP：专家的加 Berth 自己的，选不选专家都一样。
    mcp: Object.freeze(data.mcp),
    memory: data.memory && Object.freeze(data.memory),
    provider,
    providers,
    // 透明远程工作环境上下文（只读对象）；本机启动时省略（undefined）。
    ...(data.remoteEnv
      ? { remoteEnv: Object.freeze({ ...data.remoteEnv }) }
      : {}),
    // 本机 OTLP 遥测配置（只含 127.0.0.1 地址、本机令牌与服务商标签，不含上游密钥）。
    telemetry: data.telemetry ? Object.freeze({ ...data.telemetry }) : null,
    // 启动目录所在项目的成员（各检出）或 null；怎么用由插件决定。
    project: data.project ?? null,
    unattended: data.unattended,
    paths: Object.freeze(data.paths),
    // 必须静默且不失败：SessionStart / UserPromptSubmit 的 stdout 会进 Agent 上下文，非零退出会拦住 Agent。
    hookCommand: (event) => `berth group hook ${event} >/dev/null 2>&1 || true`,
    // 启动计划（launch.js 声明的 skills / 扩展 / MCP 等）进启动记录，不打到终端。
    plan: (details) => {
      planned = { ...details, plugins: notes }
      record(planned)
      writeManifest()
    },
    // 报告每项资产的实际结果，可多次调用；进启动清单，没报告的算未处理。
    report: (items) => {
      for (const item of items)
        for (const field of ["kind", "id", "status"])
          if (typeof item?.[field] !== "string" || !item[field])
            throw new TypeError(
              `ctx.report: ${field} must be a non-empty string`
            )
      reports.push(...items)
      writeManifest()
    },
  })
  record(null)
  writeManifest()
  if (acp) {
    // 群组运行时据此起适配器；tmp 由它在进程退出后删除，会话 id 由它记到 launch 这份启动清单旁。
    const spec = await hooks.acp(ctx)
    globalThis.__berth_result = JSON.stringify({
      ...spec,
      tmp: data.paths.tmp,
      launch: data.manifest.id,
    })
  } else {
    const code = await hooks.launch(ctx)
    globalThis.__berth_result = JSON.stringify(
      typeof code === "number" ? code : 0
    )
  }
}
