# 插件开发指南

写、调、发布一个 Berth 插件的操作手册。约定本身（不变的骨架、版本规则、命名空间表）见
`docs/plugin-architecture.md`；每个接入点的字段见 `docs/contribution-points.md`；接口签名只以
`plugins/berth-plugin.d.ts` 为准。本文与它们冲突时以它们为准。

给用户与 Agent 的写插件说明随 CLI 发布：`berth guide plugins`（`src-tauri/terminal/cli/berth-cli/src/plugins.md`），
`berth guide plugin-api` 直接输出 d.ts。改了约定（包边界、接入点字段、页面能力）时同步改 `plugins.md`。

## 1. 插件是什么

一个目录，目录名 = `tool.json` 的 `id`：

| 位置 | 用途 |
|---|---|
| `plugins/<id>/`（本仓库） | 官方插件源码；不随 Berth 安装，用 `berth tools install` 装 |
| 插件目录下的 `<id>/` | 运行时读取的位置：缺省 `$BERTH_HOME/tools`，可用 `berth tools dir <目录>` 改 |
| `$BERTH_HOME/state/<id>/` | 插件自己的数据（`berth.storage.dir`），第一次写入时创建；**插件包目录只读，不往里写** |

脚本是 JavaScript（ES2023 模块），由 berth-cli 内嵌的 QuickJS 运行：用户不用装 Node / Python，
下载即用。脚本能做的事只有两类：JS 内置对象，和全局 `berth.*`（宿主接口）。

**没有**：Node API（`require`、`fs`、`path`、`child_process`、`Buffer`、`process.env`）、npm 包、
`fetch`。只能 `import` 本包内的相对路径文件。

## 2. 目录结构

```text
plugins/<id>/
├── tool.json          # 清单（必需）
├── launchbar.json     # 启动栏控件（Agent 插件）
├── launch.js          # 启动脚本（Agent 插件）
├── icon.svg|png
├── install.sh|ps1     # 安装目标 CLI（org.berth.install）
├── usage.md           # 给 Agent 看的用法（guide 接入点），也是插件的 skill：frontmatter 写 name（= id）、description（什么时候读，一句话）
├── usage.json         # 用量窗口（可选）
├── sessions.json      # 会话来源声明（tool.json resources 引用）
├── private/           # 包内辅助脚本与数据，只给本插件用
├── skills/            # 插件自带的 Agent skill：<name>/SKILL.md，tools show 列出，Agent 按需读
├── src/               # 页面插件的源码（宿主不读，不发布）：vite.config.mjs 构建到 page/
└── page/              # 页面（view.page / editor.page 引用），构建产物，不进 git
```

只允许约定文件和 `tool.json` `resources` 里 `base: "package"` 声明过的文件，以及视图 / 编辑器声明引用的
脚本、页面（页面所在的顶层目录整个放行），其余 `berth tools check` 会报出。调研笔记写进知识库，不放进包。

**页面插件**（第 2 层，`docs/plugin-architecture.md` §2.4）：页面就是普通网页，可以用 React 等 npm 包，
在插件的 `src/` 下用 `vite.config.mjs` 构建到 `../page/`（例子 `plugins/excalidraw/src/`）。`pnpm build:plugins [<id>]`
构建；dev 实例的插件目录链到本仓库 `plugins/`，构建后在 dev 里重开标签页即生效。页面里 `await berth.ready`
后再读 `berth.ui.context`；没有 `fetch` 联网、没有 `process` / `fs`。

## 3. 清单 `tool.json`

```json
{
  "$schema": "urn:berth:tool-asset:1",
  "protocol": "berth.tool/1",
  "id": "aider",
  "version": "1.0.0",
  "engines": { "berth": ">=0.37" },
  "requires": { "process": 1, "fs": 1 },
  "permissions": ["process", "fs"],
  "contributes": {
    "identity": { "name": "Aider", "roles": ["agent"], "description": "Aider coding agent." },
    "agent": { "projectType": "aider" },
    "install": { "bin": "aider", "version": ["--version"] }
  }
}
```

- `version`：插件自己的版本（semver），每次改行为就升；用户报问题时据此对照。
- `engines.berth`：要求的 Berth 版本范围。本 Berth 不满足时插件**不加载**（不进启动栏、会话、用量），
  `berth tools check` 与设置页「工具」显示原因；不写即任何版本都加载。
- `requires`：脚本用到的命名空间 → 主版本。宿主不满足时启动前报 `unsupported`，不会跑到一半才失败。
- `permissions`：`process`（起子进程）、`fs`（读写本机文件）等。没声明就调用 → 报 `denied`。
  `storage`、`env`、`data` 不需要权限。
- `contributes.<接入点>`：字段与 `docs/contribution-points.md` 里 `extensions["org.berth.<接入点>"]` 完全相同。
  旧写法（`revision` + `identity` + `extensions`）照常能读，两种写在一起时旧键优先。
- `resources`（如会话声明 `sessions.json`）照旧放顶层。

## 4. Agent 插件：`launchbar.json` + `launch.js`

### 4.1 最小例子

`launchbar.json`（控件只在这里声明，宿主按它校验输入）：

```json
{
  "version": 1,
  "items": [
    { "id": "mode", "component": "select", "label": "模式",
      "options": [{ "value": "code", "label": "写代码" }, { "value": "ask", "label": "只问答" }] },
    { "id": "expert", "component": "select", "label": "专家", "optionsFrom": "experts" }
  ]
}
```

`launch.js`：

```js
// @ts-check
/// <reference path="../berth-plugin.d.ts" />

/** @type {import("berth").AgentHooks} */
export default {
  // 启动栏输入 → CLI 参数（输入已按 launchbar.json 校验）
  args: (inputs) => (inputs.mode ? ["--chat-mode", String(inputs.mode)] : []),

  async launch(ctx) {
    const args = []
    if (ctx.expert?.prompt) args.push("--system-prompt", ctx.expert.prompt)
    // 选不选专家都有：专家的 MCP 加 Berth 自己的
    const config = `${ctx.paths.tmp}/mcp.json`
    await berth.fs.writeText(config, JSON.stringify({ mcpServers: ctx.mcp }), { mode: 0o600 })
    args.push("--mcp-config", config)
    ctx.plan({ expert: ctx.expert?.id ?? null })
    return await berth.process.run("aider", [...args, ...ctx.args])
  },
}
```

`launch` 返回的数字就是终端里 Agent 的退出码。

### 4.2 宿主替你做了什么

点启动后终端执行 `berth-cli tools launch <tools>/<id>/launch.js --berth-launch-inputs <json>`。插件拿到
`ctx` 之前，宿主已经：

- 按 `launchbar.json` 拒绝未声明的输入键、校验 select 取值；
- 读好专家表（`ctx.expert`）：`prompt` 是正文、`skills` / `plugins` 是 `{name, path}`、`mcp` 里的
  `$ENV` 已展开、`plugins` 已按你的 `isNativePlugin` 筛过；
- 读取并删除一次性服务商档案（`ctx.provider`）；
- 备好本次会话要挂的 MCP（`ctx.mcp`：专家的加 `mcp/berth.json`）、读好专家记忆索引（`ctx.memory`）；
- 加载 `$BERTH_HOME/.env`、导出 `BERTH_AGENT_TTY`；
- 建好 0700 临时目录 `ctx.paths.tmp`，`launch` 结束后删除。

所以插件只写「这个 CLI 怎么接收这些东西」。

### 4.3 钩子与 `ctx`

| 钩子 | 何时调用 | 返回 |
|---|---|---|
| `args(inputs)` | 启动前 | 该 CLI 的参数数组；拼进 `ctx.args` 最前面 |
| `isNativePlugin(dir)` | 有专家插件时，逐个问 | 本 Agent 能否原生加载这个目录；不导出 = 全部跳过 |
| `launch(ctx)` | 启动 | 退出码 |
| `inspect(ctx)` | 可选；用户打开启动清单时按需运行，只读 | `ReportItem[]`：核对声明与实际（如声明了却没加载的 MCP）；不实现则显示「未验证」。不能产生费用 |

`ctx` 常用字段（完整定义看 d.ts 的 `LaunchContext`）：

| 字段 | 内容 |
|---|---|
| `ctx.args` | `args()` 结果 + 用户手动追加的参数，原样放在命令最后 |
| `ctx.inputs` | 启动栏原始输入；`args()` 拿不到 `ctx`，要结合服务商等信息时在 `launch` 里读它 |
| `ctx.expert` | 专家或 `null` |
| `ctx.provider` | 服务商或 `null`（`null` = 用 Agent 自己的登录）。`id` 是档案 id；`models[0]` 是选中模型；`endpoint("chat")` 取地址和 Key |
| `ctx.providers` | 群组 ACP 成员选了服务商时：本 Agent 能用的全部服务商（含选中那家，各自经 Berth 代理、`model` 为 `null`），其余启动为空数组。都写进会话、`acp()` 返回 `modelOption`，群里换服务商 / 模型就能不重启（见 `agent-contracts.md`「群内切换」） |
| `ctx.project` | 启动目录所在项目的成员或 `null`：`{ name, home, checkouts[], references[] }`，同 `berth project . member ls --json`。检出带 `path`、`branch`、`main`、`stale`、`agents`（在跑的 Agent）。交不交给 `--add-dir`、参考是否只读、有 Agent 在跑的检出给不给写，由插件决定；Berth 不做沙箱 |
| `ctx.mcp` | 本次会话要挂的全部 MCP（`$ENV` 已展开）：专家的加 Berth 自己的 `berth`，选不选专家都有。只写会话临时配置。`berth` 靠 `BERTH_*` 环境变量认数据目录与窗口，Agent 不把环境传给 MCP 的要显式放行（见 `plugins/codex/launch.js`） |
| `ctx.memory` | 专家记忆索引 `{ name, source, text }` 或 `null`，`text` 追加进系统提示词；还没有记忆时为空串 |
| `ctx.unattended` | 定时待办启动，没人在旁边点确认：信任启动目录；没选的启动项已按 `launchbar.json` 的 `unattended` 填好 |
| `ctx.paths` | `package`（只读）、`tmp`、`cwd`、`home` |
| `ctx.hookCommand(event)` | 接到 Agent 原生 hook 上的命令（终端状态）；静默、永不失败 |
| `ctx.assets` | 专家全部资产按类型分组（没选专家时只有 Berth 的 MCP）：`{ prompt, skills, mcp, plugins, 开放类型… }`，每项 `{ name, path, spec? }` |
| `ctx.report([{kind, id, status, reason?, source?}])` | 报告每项资产的结果（`applied` / `converted` / `skipped` / `isolated` / `kept` / `unknown`），可多次调用；没报告的资产显示为未处理 |
| `ctx.plan({...})` | 记录本次装配了什么，进启动清单「计划」一栏 |

### 4.4 隔离：只做会话级

不改 Agent 的全局配置。通行做法：建一个会话目录，把用户目录里**非用户级资产**逐项软链进去，
用户级的 skills / MCP / 插件去掉，再放入专家资产，用环境变量（如 `CODEX_HOME`、`GROK_HOME`、
`CLINE_DIR`）指过去：

```js
const session = `${ctx.paths.home}/.berth-x-session-${berth.process.pid}-${Date.now()}`
await berth.fs.mkdir(session, { mode: 0o700 })
try {
  // …软链、写配置…
  return await berth.process.run("x", ctx.args, { env: { X_HOME: session } })
} finally {
  await berth.fs.remove(session)
}
```

关闭终端时宿主会直接结束进程，`finally` 不一定执行：目录名带上 `berth.process.pid`，启动时用
`berth.process.alive(pid)` 清掉进程已不在的旧目录（`plugins/codex/launch.js` 的 `sweepStaleSessions`）。
不需要放在家目录的临时文件直接用 `ctx.paths.tmp`，不用自己清理。完整写法参考
`plugins/codex/launch.js`（TOML 配置、会话 marketplace）、`plugins/grok/launch.js`、`plugins/cline/launch.js`。

### 4.5 会话来源 `sessions.json`

Berth 直接读 Agent **自己写的**会话文件，插件不转写、不复制。字段见 `docs/agent-contracts.md`；
照 `plugins/*/sessions.json` 抄最接近的一份。写之前回答两个问题：

1. **消息存在哪？** 决定 `storage`，答案唯一：
   一行一条的文件 → `jsonl`；一个会话一份 JSON 文档 → `json`；数据库表 → `sqlite`。
2. **会话信息（项目路径、标题）和消息在一起吗？** 在一起什么都不加；不在一起时声明它在哪：
   `json` 用 `sessionDocument`（同目录另一个文件），`jsonl` 用 `sessionIndex`（SQLite 表，按路径里的 id 对上，
   例子见 `plugins/agy/sessions.json`）。

还表达不了的存储形态，扩展声明格式（宿主改一次，所有插件可用），不要在插件里写同步脚本。
写完用 `berth session ls --all --agent <id>` 和 `berth session show <会话 id>` 核对。

**声明要能被旧版 Berth 读**：正式版与开发版可能共用同一份插件。已有字段的类型和含义不改（字符串不改成数组，也不往已有的列表里加值来改变结果），
新能力只加新字段，旧版会忽略它：`locate` 之外的位置写 `locateAlso`，后补的注入前缀写 `injected.morePrefixes`，
参数里可能夹着补丁的写 `patchWithin`，其余写进 `log`。改完用已安装的正式版核对，结果要与不带这个变量时相同：
`BERTH_TOOLS_DIR=<仓库>/plugins /opt/Berth/resources/bin/berth project <项目> session ls --agent <id>`。

**让 Agent 能完整分析会话**：`berth_sessions` 的 `open`（命令行 `berth session show <会话 id> --open`）把会话整理成
目录、分段的完整对话（每步带摘录）和每步的参数与返回。先只写 `message` 与 `tools`，挑最大的、压缩过的、派过子 Agent 的几个会话各开一次，
照开头 `Not covered` 里写的补，直到 `records Berth does not recognize` 消失：

| 看到什么 | 在 `sessions.json` 里补什么 |
|---|---|
| 认不出的类型，内容有用 | `log.rows` 加一条：`when` 是 JSON pointer → 条件（值、值的列表、`true`/`false` 有没有、`{"prefix": […]}`），`as` 是 `user` / `agent` / `note`（注入、通知，不算用户说的）/ `summary`（压缩摘要）/ `call` / `result` / `ignore`；再写 `text`、`id`、`name`、`input`、`output`、`failed` 各在哪。从上到下第一条命中的生效，`more: true` 的只取一部分、其余照常读 |
| 认不出的类型，与内容无关 | 逐个列进 `log.ignore`，不要用一条规则盖住一片：以后多出来的类型才看得见。类型名由 `log.types` 的几个位置拼成 |
| 系统注入算成了用户发言 | `message.injected`；已发布过的声明补在 `morePrefixes` |
| 没记成败 | 返回里有固定字样就写 `log.marks`（从上到下第一条出现的生效，`markWithin` 限定只看开头多少字）；真没记就留着这句说明 |
| 用途不明的工具 | `tools`：`kind` 与路径、命令、改动前后各在哪；改动文件、提交、步骤之间的关联，以及对话里每步留多少，都靠它算 |
| 返回没有对应的调用 | 不记调用 id、并行调用都在同一条记录里：`log.callsTogether`；写文件不按顺序：`log.order` |

其余按需：`log.file`（同目录有记得更全的文件）、`log.children`（子会话的文件、父会话 id、派活时的名字；不写就从派活那步的
返回里找能打开的会话 id，但 `find` 没法把子会话归到主会话那一行）、`log.inherited`（子会话开头照抄了父会话）、`log.continues`（一个会话接着写在另一个文件里）、
`log.compaction`（压缩记在另一个文件里）。字段含义见 `berth-tool-core/src/session_events.rs`。

最后在 `src-tauri/terminal/cli/berth-cli/fixtures/sessions/<id>/` 放一份很小的样例：内容自己编，字段结构照真实文件，情节与其他几份相同。
共用测试 `every_declared_agent_reads_completely` 会读它；声明了 `sessions.json` 却没有样例会失败。

### 4.6 群组 ACP 模式 `acp(ctx)`

要让 Agent 进群，`tool.json` 声明 `contributes.agent.acp: true`，`launch.js` 再导出 `acp(ctx)`，返回适配器怎么起（字段见 `docs/agent-contracts.md`「群组 ACP 模式」）。
专家、服务商、`ctx.mcp` 的装配与 `launch` 相同，差别只在不 `run`，而是把命令交给群组运行时：

```js
async acp(ctx) {
  const bin = `${berth.storage.dir}/acp/node_modules/.bin/x-acp`   // install.sh 锁版本装进插件数据目录
  if (!(await berth.fs.stat(bin))) throw new Error("x-acp 未安装，在设置 → 工具里重新安装")
  // 适配器起目标 CLI 时不让加参数：写个包装脚本，经适配器认的环境变量指过去
  const wrap = `${ctx.paths.tmp}/x-wrap`
  await berth.fs.writeText(wrap, `#!/bin/sh\nexec x -e ${ctx.paths.package}/private/extensions/approve.ts "$@"\n`, { mode: 0o700 })
  return { argv: [bin], env: { X_ACP_COMMAND: wrap }, delegation: false, approvesAllTools: true }
}
```

- `ctx.paths.tmp` 活到 ACP 进程退出，包装脚本、会话配置都放这里。`acp()` 返回后 launch 进程就退出了，
  不能再按它的 pid 判断会话是否还在（agy：agents 目录里放指向 tmp 的软链，悬空即清）。
- Agent 若把会话文件的绝对路径记进共享索引（Codex 的 `state_*.sqlite`），隔离目录在 tmp 下删掉后
  `session/load` 就找不到；这类索引不要软链进会话目录，让 Agent 回落到按文件查找。
- 目标 CLI 自己没有审批机制时，可以用它的扩展 / hook 在每个工具调用前请求确认，适配器把确认转成
  `session/request_permission`，这时才声明 `approvesAllTools: true`（pi：扩展里 `pi.on("tool_call", …)` 调 `ctx.ui.confirm`）。
- `delegation` 只在实测适配器会把 `mcpServers` 交给 Agent 时才开（pi-acp 0.0.34 不会，cline 3.0.62 未确认；
  codex-acp 2.12.0、claude-agent-acp 0.112.0、agy、grok、hermes 会）。
- 关掉适配器会推给客户端的启动横幅（pi 的 `quietStartup`），否则会混进第一轮回答。

## 5. 包内脚本：`berth tools run`

状态栏、用量快照、登录模型列表这类「由宿主或 Agent 调起的小程序」写成包内脚本，默认导出一个函数：

```js
// private/usage-snapshot.js
export default async function (argv) {
  const text = await berth.fs.readText("~/.x/usage.log", { tailBytes: 1 << 20 })
  console.log(JSON.stringify({ used: parse(text) }))
  return 0 // 退出码
}
```

调用方式：

- Agent 侧（如状态栏命令）：`berth tools run <id> private/statusline.js`；
- tool.json 里的命令（`usage.command`、`logins[].models.command`）：
  `["${berth}", "tools", "run", "<id>", "private/x.js", "参数"]`。`${berth}` 由宿主换成同版本的 berth-cli，
  不依赖 PATH。

`argv` 是命令行余下的参数；`console.log` 写 stdout，`console.error` 写 stderr；
`berth.process.stdin()` 读完整个 stdin。脚本必须在包内，不能运行包外文件。

## 6. 接口速查

全部返回 Promise，**每个调用都要 `await`**。失败抛出带 `reason` 的错误（`invalid-params` / `denied` /
`not-found` / `unsupported` / …）。

| 命名空间 | 常用 |
|---|---|
| `process` | `run`（交互、继承终端）、`exec`（取输出，可带 `stdin` / `timeoutMs`）、`open`（常驻程序逐行对话，如 stdio JSON-RPC）、`which`、`alive`、`pid`、`stdin` |
| `fs` | `readText`（`tailBytes`）、`readBase64`、`writeText`（原子写，`mode`）、`stat`、`list`、`mkdir`、`remove`、`symlink`、`copy`、`rename`、`resolve` |
| `data` | `parseToml` / `stringifyToml`（JSON 用内置 `JSON`） |
| `env` | `vars`（环境变量快照）、`platform`、`project()` |
| `storage` | `get` / `set` / `remove`，`dir` = 插件数据目录 |
| `editor` | `render(path, { out, format })`：Berth 窗口用本插件 `embed` 编辑器页面出图写到 `out`（要 `fs`，窗口须开着） |

路径必须是绝对路径或 `~` 开头。

## 7. 调试与验证

```bash
berth tools check <id>                                   # 静态自检：接入了哪些位置、有没有多余文件
berth tools launch <tools>/<id>/launch.js --plugins <专家>  # 专家的插件各自 native / skipped
berth tools launch <tools>/<id>/launch.js --inspect <清单 id>  # 对一份启动清单运行 inspect 钩子
berth terminal create --project <项目> --agent <id> --input expert=<专家>   # 真实启动，与启动栏同一路径
berth terminal capture -t <终端>                         # 看 Agent 输出（装配结果看启动清单 $BERTH_LAUNCH_MANIFEST）
berth tools run <id> private/x.js [参数]                 # 单独跑包内脚本
```

开发本仓库的官方插件时，让正式版和开发版直接用源码这一份（各自执行一次，记在 `$BERTH_HOME/plugins.json`）：

```bash
berth tools dir <仓库>/plugins
```

- 改完即对两边生效，下次启动 Agent 就用新的；`src/` 下有 `vite.config.mjs` 的页面插件改源码后先 `node scripts/build-plugins.mjs <id>`；
- 正式版的 Berth 比源码旧，声明文件只加新字段，不改原有字段的类型和含义；
- 进了 git 的插件不能在 Berth 里更新或卸载（会换掉没提交的改动），不想用就停用；
- 只在本机用、不进仓库的插件也可以放这里，加进 `.git/info/exclude`。

验收至少覆盖：`check` clean；启动清单（`$BERTH_HOME/run/launches/`）里每项资产都有结果，没有未处理项；发一句话能收到回复；退出后会话目录已删除。

## 8. 常见坑

- **忘了 `await`**：`berth.*` 都是异步的，漏掉会在脚本结束后才执行，或静默不生效。
- **`exec` 会关掉 stdin**：要和程序来回对话（如 `codex app-server`）用 `process.open`。
- **往包目录写文件**：包目录只读（更新会覆盖）；生成的数据放 `berth.storage.dir`。
- **改 Agent 的全局配置**：只有 Agent 没有会话级入口时才不得已为之（如 agy 的 statusLine），
  且只在用户没配时写，不覆盖用户已有设置。
- **`args()` 里需要服务商**：`args()` 只拿到输入；要看 `ctx.provider` 的参数在 `launch` 里用 `ctx.inputs` 算。
- **接口不够用**：不要绕路（拼 shell、读别的插件文件）。按 `plugin-architecture.md` §7 给命名空间加可选字段或方法
  （只增不改），同时更新 d.ts、prelude、变更记录。
- **按 Agent 名在宿主里写分支**：不允许。差异都写在插件自己的脚本里。

## 9. 发布与安装

- 最简单：插件目录放进 `$BERTH_HOME/tools/` 就能用，设置 → 工具点「刷新」即出现；没有 `plugins.json` 条目即启用。
  设置 → 工具 → 某插件「打包」生成 `<id>-<version>.zip`（条目都在 `<id>/` 下，保留文件权限；选文件的规则同下面的组网共用），
  对方解压进插件目录（页头「打开插件目录」）即可。
- 官方插件：源码在 berth 仓库 `plugins/<id>/`，`scripts/publish-plugins` 同步到公开的插件仓库
  zcsverse/berth-plugins（根下每个子目录一个插件）。Berth 不自带插件，用户在设置 → 工具「插件仓库」点选，
  或 `berth tools install <id>`（= `<插件仓库>#<id>`；`#<子目录>` 适用于任何一个仓库放多个插件的情况）。
  改了 `plugins/` 并发布 Berth 后要再跑一次 `scripts/publish-plugins`；页面插件由它先构建，发布 `page/`、去掉 `src/`。
- 第三方：插件目录放进一个 git 仓库，用户 `berth tools install <git 地址>`；`berth tools update` / `remove` /
  `enable` / `disable` 管理生命周期，状态记在 `$BERTH_HOME/plugins.json`。
- 组网共用：在管理端执行 `berth tools push <id 或目录>…`，插件存进守望节点（`docs/hub-light-sync.md` §5）。之后改好了把
  `version` 加上去并提交，管理端自动传（页面插件先构建），不用再 push。源码仓库里的
  插件按 git 的忽略规则打包，没提交的改动也会带上；页面插件要先构建。`berth tools rollback <id>` 退回上一版，再退一次就回来。
  其余设备自动装上、跟着更新；共用后在本机不能单独改。设置 → 工具的插件详情里也能发布、退回、更新、停用和删除（管理设备）。
- 发布前：`berth tools check` clean；`requires` 写全；密钥不进包（MCP 里写 `$ENV_NAME`）。
