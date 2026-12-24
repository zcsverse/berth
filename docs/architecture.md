# Berth 当前架构与数据流

> 核验基线：2026-12-05 当前工作树（`feat/headless-core` 桌面与无头双形态宿主基线）。本文描述“现在如何运行”，不是路线图。
> 产品取舍、禁止事项与验证纪律以 `AGENTS.md` 为准；历史删除只查
> `docs/REMOVED.md`。

## 1. 产品边界

Berth 是一个面向本地与自托管环境的项目工作台：项目是容器，Agent 在项目目录里的原生 CLI/PTY 中工作。
产品循环是读取本地会话、选择资产与启动参数、运行 CLI、把文件/Git/知识产出收回项目。
简称「读 / 配 / 跑 / 收」：读 = 按项目归位各 Agent 本地会话（`src-tauri/core/berth-core/src/sessions/`），
配 = 给项目挑 Agent / 服务商 / 启动资产（`~/.berth/tools/<id>/`），跑 = 在项目目录启动 Agent CLI
（termd），收 = 产出落回知识库、待办、Git。新功能要落在其中一步；删掉后主线仍走得通的是「卫星」，
必须挂在主线上。

宿主具备**桌面**（`berth-gui`，Tauri 3 + CEF）与**无头**（`berth serve`，零图形依赖）双形态，两者进程内链接同一份纯 Rust 核心 `berth-core`；浏览器经远程访问（免证书 HTTP + 聚合 WebSocket `/__berth/events-ws`，可选自定义 PEM 证书走 HTTPS/h2 + 注入 shim）或另一台 Berth 经设备 socket（`remote.sock`）接入同一套核心命令。

当前明确不是：多租户 SaaS、ACP GUI 对话客户端、Chat Channels 客户端、Agent
品牌配置中心、内置 Skills/MCP 管理矩阵或第二套终端生命周期。

## 2. 技术栈与运行单元

| 层 | 当前实现 | 事实入口 |
|---|---|---|
| 前端 | Next.js 16、React 19、静态导出、next-intl、Zustand | `package.json`、`next.config.ts`、`src/` |
| 桌面壳 | Tauri 3 + CEF（窗口/托盘/剪贴板/拖拽/更新/通知 + `core_bridge`） | `src-tauri/tauri.conf.json`、`src-tauri/src/lib.rs`、`src-tauri/src/core_bridge.rs` |
| 业务核心 | 纯 Rust 无图形 `berth-core`（统一命令路由表、Raw 字节路由、远程访问服务、后台服务、CLI 控制面） | `src-tauri/core/berth-core/` |
| 统一 CLI / 无头宿主 | `berth` 单二进制（`berth serve` 无头宿主 + 可选 `embed-frontend` 内嵌前端 + `berth-termd` 守护 + `berth node` + `berth mcp serve`） | `src-tauri/terminal/cli/berth-cli/` |
| 终端 | `berth-termd` daemon + SDK + GUI/CLI adapters | `src-tauri/terminal/` |
| Tool / 插件核心 | 纯 Rust `berth-tool-core` + `berth-plugin-api` | `src-tauri/tool/berth-tool-core/`、`src-tauri/tool/berth-plugin-api/` |
| 项目与专家对话核心 | 纯 Rust `berth-project-core` + `berth-group`（实体 + 迁移 owner + 数据实例解析 + 项目/对话领域服务） | `src-tauri/project/berth-project-core/`、`src-tauri/project/berth-group/` |
| 凭据代理 | 纯 Rust `berth-provider-proxy` | `src-tauri/provider/berth-provider-proxy/` |
| GUI 控制协议 | 零 IO DTO/codec crate | `src-tauri/control/berth-control-proto/` |

![Berth 框架结构图](./diagrams/framework.svg)

Next 使用 `output: "export"`，生产前端输出到 `out/`：
- 桌面模式由 Tauri `frontendDist` 内嵌加载；
- 远程浏览器访问由 `berth-core/src/remote/mod.rs` 注入 `src/lib/transport/remote-line.js`、`src-tauri/core/berth-core/src/remote/shim.js` 以及 `window.__BERTH_HOST_HEADLESS__` 标记（`src/lib/transport/detect.ts` 的 `isRemoteBrowser()` / `isHeadlessHost()`）；未注入 shim 的裸浏览器仍被判为 `unsupported`。
  页面到宿主三条 WebSocket，页面自己判活：终端专线 `/__berth/term`、命令线 `/__berth/rpc`（首帧到达前与被拦时退回 HTTP `/__berth/invoke`）、事件流 `/__berth/events-ws`（被拦时退回 SSE）。前台每秒 `ping`，2 秒没回音另开备用连接竞速、先通的接管（宿主按 `received` 续传、命令与日志按 `Berth-Call` 去重），一条开备用时其余也在等回音的一起开（到另一台设备的线路不开备用：都走同一条设备连接）；15 秒没回音判死重连。阈值与实测依据见 `remote-line.js` 头部常量注释。

## 3. 仓库结构

```text
.
├── AGENTS.md                    # 产品主线、红线、工作流
├── CLAUDE.md                    # Claude Code 指向 AGENTS.md 的薄入口
├── docs/
│   ├── README.md                # 项目说明与文档地图
│   ├── architecture.md          # 当前架构与数据流
│   ├── diagrams/                # 源码驱动的 SVG 图
│   └── ...                      # 专项契约、验证、删除历史
├── src/                         # Next 静态前端
├── src-tauri/
│   ├── src/                     # 桌面壳 berth-gui（Tauri 3 + CEF + core_bridge）
│   ├── core/berth-core/         # 纯 Rust 无图形核心（命令路由表、远程服务、后台服务）
│   ├── project/                 # 项目持久化核心（berth-project-core）与专家对话（berth-group）
│   ├── tool/                    # Tool core（berth-tool-core）与插件运行面（berth-plugin-api）
│   ├── provider/                # 服务商本地代理（berth-provider-proxy）
│   ├── control/                 # GUI control 协议 crate（berth-control-proto）
│   ├── device/berth-node/       # 节点协议 crate（GUI 与 CLI 共用，见 §7.11）
│   └── terminal/                # shared / daemon / sdk / cli（berth 单二进制）
├── .trellis/spec/               # 修改模块前读取的可执行契约
└── .agents/skills/              # 项目级 Agent skills
```

`out/`、`node_modules/`、`src-tauri/target/`、`outputs/` 是生成物或本机构建物，不是架构事实来源。

配套图：

- [框架结构图](./diagrams/framework.svg)
- [工作区布局图](./diagrams/workspace-layout.svg)
- [核心数据流图](./diagrams/data-flow.svg)

## 4. 宿主启动（桌面与无头双形态）

同一数据目录通过 `berth-core::host_lock`（`src-tauri/core/berth-core/src/host_lock.rs`）保证同一时间仅有一个宿主服务，桌面启动时向无头宿主发 `SIGTERM` 接管。

### 桌面形态（`berth-gui`）

```text
src-tauri/src/main.rs
  ├─ --credential-helper → berth_core::git::credential::run_credential_helper() → 退出
  └─ 普通启动 → berth_lib::run()（Tauri 3 + CEF；--headless 时切 MockRuntime）
```

`src-tauri/src/lib.rs` 的 setup 建立日志、平台 PATH/Tauri plugins、`TerminalManager`、有效 `BERTH_DATA_DIR`、SQLite/migrations、构造 `Arc<berth_core::Core>` 并启动 `berth_core::services::start(&core)`、`berth_core::control::spawn`（CLI 控制面）与 `core_bridge::host_remote`（远程访问服务），最后创建主窗口。

桌面 IPC 由 `src-tauri/src/core_bridge.rs` 的 `invoke_handler` 包裹 `tauri::generate_handler!`：
- 核心路由表命中的命令先过窗口白名单 `is_trusted_window(webview.label())`（与 `src-tauri/capabilities/default.json` 保持一致），再直接派发给 `berth-core`（支持 JSON 与原始字节 `InvokeBody::Raw` / `InvokeResponseBody::Raw`）；
- `generate_handler!` 仅保留 12 条桌面专属命令（剪贴板文件、拖拽、窗口样式/托盘、应用自更新、`device_fetch`、`terminal_attach_channel`、系统通知）。

### 无头形态（`berth serve`）

```text
src-tauri/terminal/cli/berth-cli/src/main.rs
  ├─ --__internal-daemon → 终端守护进程（berth-termd）
  ├─ --credential-helper → serve::run_credential_helper()
  ├─ berth serve         → serve::run()（berth-core + HeadlessShell + remote.sock / HTTP(S) + login shell PATH 导入）
  ├─ berth remote        → remote::run()（setup / status / pair / devices / revoke，共用 SQLite + keyring）
  ├─ berth service       → service::run()（Linux systemd --user + linger 检测 / macOS launchd）
  ├─ berth self-update   → self_update::run()（SHA256 校验原子替换，平滑重启 serve 不杀 berth-termd）
  └─ berth mcp serve     → mcp::run()（标准 stdio MCP Server，见 §7.10）
```

`berth-cli/src/serve.rs` 特点（零 GTK / X11 / Wayland / CEF / `libdbus` 动态依赖）：
- `berth-cli/Cargo.toml` 提供 `default = ["serve"]`、`embed-frontend`（编译期 `build.rs` 内嵌静态前端 `out/` 实现单文件部署）与可选 `os-keyring`（默认关闭，凭据落数据目录 0600 文件）；
- 静态资源优先级：**显式 `BERTH_STATIC_DIR` > 编译期内嵌前端（`embed-frontend`） > 可执行文件旁 `out/`**；缺失 `index.html` 时打启动 `WARN`；
- Unix 下用 `tokio::select!` 同时监听 `SIGINT` 与 `SIGTERM`，优雅退出时清理 `remote.sock` 并释放单宿主锁；
- 通过 `RemoteAccessStatus.isHeadless` 与注入 `window.__BERTH_HOST_HEADLESS__` 向前端报告无头状态，前端（`isHeadlessHost()`）直接隐藏桌面自更新、托盘与窗口专属调用；
- 无显示器环境下 `berth-cli/src/gui_launch.rs` 与 `node/tunnel.rs` 直接通过 `std::env::current_exe()` 拉起 `berth serve`。

服务器部署（`berth doctor` 检查后两条）：
- 二进制用发布的 `berth-headless-<版本>-<target>`（ubuntu-22.04 构建，glibc ≥ 2.35 可用）；更旧的系统在同版本 glibc 的容器里编。不要拷贝高版本 glibc 编出的二进制再用 `ld-linux` 加载器包装：`current_exe()` 变成加载器，宿主与内嵌 termd 都拉不起。
- 常驻进程是 `berth serve`，用 `berth service install`（root 需 `loginctl enable-linger root`）。不要让服务管理器常驻 `berth node serve`：它空闲 10 分钟正常退出，重启时连带杀掉它拉起的宿主与全部终端。

### 路径

| 数据 | 根目录 | 解析入口 |
|---|---|---|
| tools、experts、prompts、skills、mcp 等用户资产 | `$BERTH_HOME`，默认 `~/.berth` | `src-tauri/core/berth-core/src/platform/paths.rs` |
| SQLite、uploads、logs、cache、`remote.sock` | `$BERTH_DATA_DIR` 或实例默认数据目录 | `src-tauri/core/berth-core/src/platform/paths.rs` |
| Trellis、knowledge 等项目状态 | 项目内 `.trellis/` / `.berth/` | 各领域模块 |

开发脚本允许 HOME 与 DATA 分离（`berth-core::instance` 在运行时区分 `Dev` / `Release` 实例）。禁止在其他模块手拼这些根目录。

## 5. 前端框架

### 路由与生命周期

`src/app/page.tsx` 将根路径替换到 `/workspace`。`src/app/layout.tsx` 安装 i18n、theme、
appearance 和桌面基础组件。`src/app/workspace/layout.tsx` 是工作区宿主：

```text
AppWorkspaceProvider
  → AppUiRuntime
  → GitCredentialProvider
  → ConversationRuntimeProvider
  → WorkspaceRuntimeHost
  → TabProvider
  → DocumentContextProvider
  → PointerProvider
  → FolderLayoutShell
```

业务状态主要在 Zustand；Provider/render-null runtime 负责订阅、初始化、持久化和清理。

### Workbench

`src/lib/workbench/catalog.ts` 是 page/panel 事实表：

- pages：只有 `settings`；
- settings panels：以 catalog 和 `src/components/settings/pages/index.tsx` 为准。

git / 待办与专家对话 / 记忆是侧栏视图（`useSidebarViewStore`），不是 workbench panel。

面板归属与顺序固定在 catalog（`WORKBENCH_LAYOUT`），不可移动/隐藏，也不持久化；
只有各 page 的当前选中面板存在进程内（`use-workbench-layout.ts`）。

### 状态所有权

| 状态 | 所有者 |
|---|---|
| folders / conversations / branch | `src/stores/app-workspace-store.ts` |
| primary tabs | `src/stores/tab-store.ts` + SQLite |
| file tabs / editor state | `src/stores/workspace-file-store.ts` + localStorage |
| pane placement | `src/stores/workspace-layout-store.ts` |
| terminal live state | `src/stores/terminal-runtime-store.ts` |
| sidebar / aux UI | `src/stores/app-ui-store.ts` + localStorage |
| workbench layout | `src/lib/workbench/layout-storage.ts` |

高频或非序列化对象留在局部 controller/runtime，不复制进全局 store。

![Berth 工作区布局图](./diagrams/workspace-layout.svg)

## 6. 前后端边界

```text
React / Zustand action
  → src/lib/api.ts 或领域 facade
  → src/lib/transport/getTransport()
  → TauriTransport.call / subscribe（桌面直调或远程 shim 经 HTTP/2 /__berth/invoke/<cmd>）
  → berth-core::router（统一核心命令路由表，213 条核心命令，支持 JSON 与 Raw 字节体）
     ├─ 命中 → berth-core 领域/service → SQLite / filesystem / keyring / process / terminal SDK
     └─ 未命中 → 宿主外壳（桌面：12 条 Tauri 专属命令；无头：明确报不支持）
```

`src/lib/transport/tauri-transport.ts` 是业务 `invoke` / event adapter。业务模块不得用
HTTP `fetch` 或直接 `invoke` 绕过它。

核心命令统一在 `src-tauri/core/berth-core/src/router.rs` 经 `routes!` / `router::register` 登记（登记时重名直接 panic，并由单测守卫全领域覆盖）；桌面专属命令留在 `src-tauri/src/lib.rs` 的 `generate_handler!`。

## 7. 核心数据流

![Berth 核心数据流图](./diagrams/data-flow.svg)

### 7.1 打开项目

```text
UI
  → src/lib/api.ts::openFolder/openFolderInWorkspace
  → commands/folders.rs
  → berth_project_core::service::folder_service（共享项目领域服务）
  → SQLite folders
  → folder://changed 或 folder://open-in-workspace
  → AppWorkspaceProvider / WorkspaceOpenFolderListener
  → app-workspace-store / tab-store
  → workspace shell
```

`berth project ls`（CLI）走同一 service 的只读投影，不经过 GUI control：

```text
berth project ls → berth-project-core::instance（数据实例解析）
                 → berth-project-core::open::open_or_upgrade（ExistingOnly，只读开库）
                 → berth-project-core::service::folder_service
```

`AppWorkspaceProvider` 启动时只加载 folder 列表。Agent 历史不是启动必扫项。

### 7.2 Tool 与 Agent 发现

```text
$BERTH_HOME/tools/<id>/tool.json
  → berth-tool-core parser/repository
  → src-tauri/src/tool/ adapter
  → agent identity / provider declaration / sessions resource
  → launchbar、Tools、model provider、session reader 等消费方
```

普通工具与 Agent 使用同一协议；`identity.roles` 决定是否投影为 Agent。未知字段由开放
JSON 投影保留，局部错误形成 diagnostics。

GUI 的 Tools 页面经 `tool_assets` command 只读资产、`research.md` 和 `usage.md`，不执行
action。Tool action 的 CLI 执行面在 `berth-cli/src/tools/`。

### 7.3 Agent 启动

```text
status bar / conversation terminal action / launchbar UI
  → launchbar command 读取 tools/<id>/launchbar.json
  → 前端收集 typed inputs
  → createAndOpenPrimaryTerminalDetailed()
  → terminal_create
  → 可选 model_provider::injection
  → berth-cli tools launch tools/<id>/launch.js --berth-launch-inputs <json>
  → berth-term-sdk → berth-termd → PTY → 原生 Agent CLI
```

同一 JSON 也写入 `BERTH_LAUNCH_INPUTS`。React/Rust 不拼目标 Agent argv。
`tool.json` action plan 与桌面 Agent `launch.js` 是两个入口，不得互相回退。

### 7.4 模型服务商

```text
Settings / launchbar
  → model provider commands
  → SQLite provider rows + keyring secret
  → model_provider::injection::resolve_for_launch
  → tool.json providerInjection
  → env + provider extra args
  → terminal_create → launch.js
```

Tool parser 只投影声明，不访问 keyring 或网络。

### 7.5 终端

```text
TerminalView / terminal-runtime-store
  → terminal_* frontend API
  → berth-core/src/commands/terminal.rs（核心路由：create/list/get/send/detach/resize/terminate/write_raw 等）
  → 桌面专属：src-tauri/src/commands/terminal_tauri.rs（terminal_attach_channel）
  → 远程专线：berth-core/src/remote/mod.rs（/__berth/term WebSocket + ChannelSink）
  → berth-core/src/terminal/TerminalSessionManager
  → berth-term-sdk → local IPC → berth-termd → engine → PTY
```

Daemon 拥有 session/window/pane/PTY。GUI manager 只维护 live handle/index 和 Tauri channel
adapter。高频输出通过 `terminal_attach_channel` 二进制 packet 进入前端；CLI 也直接使用
SDK，因此 GUI 与 CLI 能发现同一个 daemon 会话。
命令面只留 GUI / SDK / CLI 与 attach 帮助所列按键实际用到的部分（2026-11 lean-berth 收缩）；
退役命令在协议里原位占位为 `Reserved`，台账永不复用，清单见 `docs/REMOVED.md`。

### 7.6 会话历史读取

```text
tools/<id>/tool.json
  → org.berth.agent.sessions resource
  → package 内 sessions.json
  → sessions/declarative.rs（JSONL / 普通 SQLite）
  → sessions/project provider + query + index + reconcile
  → project_agent_session_index / conversations
  → list_project_agent_sessions
  → src/sessions/project cache/hook
  → resolve_project_agent_session
  → openLaunchShelf（选好该会话，启动对应 Agent 接着聊）
```

声明类型、selector 取值与消息角色判定在 `berth-tool-core/src/sessions.rs`，
`sessions/declarative.rs` 与 CLI `berth session last`（`berth-cli/src/session.rs`，
某 Agent 在某目录最新会话的最后一条 assistant 文本，读 JSONL 与 JSON 文档）共用。

关键规则：只读有效声明；无声明时明确不支持；列表有界分页；已发现摘要可写入 session
index；reconcile 合并 native identity 与 SQLite conversation，并保留用户锁定标题。

`src/components/project-management/session-management/` 当前没有生产挂载点，不能当作项目
workbench 的活跃 panel。Berth 不显示会话正文：人点会话是继续它，Agent 用 MCP `berth_sessions` 读；
群组日志经 `get_folder_conversation` 按轮次增量读取。

### 7.7 待办与专家对话

```text
待办（GUI 与 CLI `berth todo` 同一实现，跨设备同步）：
UI → runtime_bridge_operation（personal.*）→ hub sync
定时待办：todo_scheduler
   → 选了专家：专家对话 `routine-<待办 id>`（ACP 成员，不列进对话列表）
   → 选了 Agent：create_terminal_core → launch.js / termd
   → 观察这一轮的结局或终端状态 → 写回待办的 last_run

专家对话（只有全局一处，不分项目）：
UI → runtime_bridge_operation（group.*）→ berth_group → <数据目录>/global/threads
   → 后台进程 `berth group watch` 起 ACP 适配器
```

### 7.8 知识库

```text
侧栏「记忆」 / berth knowledge / MCP / 插件 knowledge.addSource
  → HubSyncEngine（berth-mesh sync_client）
  → 未入网：本机库 <数据目录>/hub/hub_sync.db；入网：Hub（本机只留缓存）
  → 原件链接 berth://file/<node_id>/<资料目录内路径>，见 ADR-003
```

外部 CodeGraph/GitNexus 是可选 provider；失败不改变本地知识库的基本可用性。

### 7.9 文件阅读与编辑

```text
file tree / open request
  → workspaceRuntime
  → workspace-file-store
  → workspace_files commands
  → filesystem
  → FileWorkspacePanel → file viewer
```

文本进入 CodeMirror；PDF、Office、Image、HTML、插件编辑器（如 Excalidraw 画板）共享 file workspace tab 和
Header/runtime seam。详细分类见 `.trellis/spec/frontend/file-viewers.md`。

### 7.10 CLI 请求桌面动作与标准 MCP Server

```text
berth CLI
  → berth-control-proto JSON-RPC line protocol
  → src-tauri/core/berth-core/src/control/ local socket
  → shared folder/file core
  → workspace events
  → main window claim / complete
```

当前方法包括 hello、GUI status、project add、file open。`project ls` 已改为 CLI 直连共享
项目 crate（GUI 未运行也可用，见 §7.1），只读探测不拉起 GUI。
该通道与 terminal daemon IPC 完全独立。

此外，`berth mcp serve`（`src-tauri/terminal/cli/berth-cli/src/mcp.rs`）提供标准 MCP stdio 出口，协议层由 `rmcp` 处理，支持 2026-07-28 并兼容旧的 `initialize` 握手，只留 Agent 自己做不到的七个工具（`berth_list` 指路、`berth_browser`、`berth_terminal_capture`、`berth_terminal_send`、`berth_office`、`berth_doctor`、`berth_sessions`），其余走 `berth` 命令；在本进程里调 `berth-core` / `berth-cli` 既有实现，不另起 `berth` 子进程（操作另一台设备的终端仍走远端命令行）。多步操作写在唯一的内置 skill `$BERTH_HOME/skills/berth/`：`SKILL.md` 是目录，正文按用途分在 `tasks` / `devices` / `knowledge` / `office` / `doctor`.md；`instructions` 只指向 `SKILL.md`，工具说明指向各自那一份，标准 `skills/list`、`resources/read` 与 `berth guide` 读到同一份（`mcp/skills.rs`、`guide.rs`）。`berth_doctor` 与 `berth doctor` 是同一次只读检查（`berth-cli/src/doctor/`），其中窗口截图与最近操作的时间线经控制 socket 的 `ui.inspect` 现场取（宿主 `control/inspect.rs`，页面 `src/lib/diagnostics/`，截图放 `paths::screenshots_dir`），只在本机显示，不进上报；在跑的 Agent（终端、会话 id、工具是否比它启动时更新）与插件目录也一样；`action: trace`（`berth doctor --trace`，`doctor/trace.rs`）按时间列出一次次命令：页面每次调用的编号（`remote-line.js`，请求头 `berth-call`）同时写进操作时间线、慢命令上报和宿主日志的调用范围（`remote::call_buffered` 建，后台任务经 `rt::spawn` / `rt::spawn_blocking` 沿用），三处靠它对上；宿主执行超过 1 秒的命令把各步耗时（`call_steps.rs`：外部程序用 `timed_output`，HTTP 用 `timed_send`，其他等待用 `step`，阻塞的活按派发处代码位置）写一行日志，平时只在内存；不记参数与内容，不进上报；`action: state`（`--state`，`doctor/state.rs`）经控制 socket 的 `host.state`（宿主 `control/inspect.rs`）取此刻的状态：在执行的命令与正在做的步骤（`call_steps::running`）、监听（`workspace_state::watched`、`data_watch::watched`）、页面（`remote::pages`）、设备（`devices::connections`）、数据库连接与线程，看锁都有时限（`rt::peek`）；`action: report` 把脱敏后的内容填进 GitHub 新建 issue 页面，由用户自己提交。`berth_sessions` 只读，找各 Agent 的会话（`find`）、整理成可以读完的全文（`open`），与 `berth session list --all`、`show --open` 同一实现（`berth-cli/src/session_log.rs` 与 `session_log/open.rs`）。记录怎么读在 `berth-tool-core/src/session_events.rs`；各 Agent 的差别只写在 `sessions.json` 的 `log`，认不出的记录按类型计数写在结果开头。`open` 由程序整理、不调模型：短会话直接返回全文，长会话写 `overview.md`（每轮与步骤之间的关联）、`dialogue-NN.md`（按轮次切开的全部对话，每步带改动、命令、报错的摘录，取舍只看 `sessions.json` 声明的 `kind`，见 `session_log/digest.rs`）、`steps/`（每步全文）到运行时目录（`paths::opened_sessions_dir`，只留最近 10 个，登出即清）并返回目录。不建索引，每次现读，`find` 有时限；原文照给，不进上报；读不了的存储（SQLite）会说明。每个 Agent 启动时都由宿主挂上它（见 `expert-runtime.md`）。Agent 自己会的（读文件、搜索、Git）不做成工具：`berth_list` 只说用户在看什么、选中了什么，以及每份内容能直接读的文件路径；PDF、Office、网页、面板与未保存修改由宿主写成文字版放在运行时目录（`paths::reading_copies_dir`，`workspace_state/extract.rs`）。

### 7.11 远端 Berth 节点（多设备）

个人组网的目标架构与实施边界见 [ADR-001](decisions/001-personal-mesh.md)，运行诊断见 [Linux Hub](hub-linux.md)。

**Mesh 连接诊断**：组网面板区分本机已入网和 Hub 当前是否可用；多机状态里的「直连 / Hub 中继」来自 iroh 连接选中的路径，握手和心跳时采样。未选定路径、旧端没有上报或已断开时不显示标签。它只表示本机到该节点的当前路径，不能据此认定整次传输都走直连，也不代表手机到网关的路径。

默认中继通配监听时，Hub 对外通告请求主机和内嵌 HTTP 中继实际端口，内部网关使用回环连接。若反代改写 Host、对外端口不同或中继使用单独域名，启动 Hub 时须用 `--relay-url` 指定真实中继入口。已有成员配置里的通配地址仅在读取时按保存的 Hub 地址修正，不重写凭据。

**SSH 设备通道**

在本机使用另一台装了 Berth 的设备上的项目：对方打开的项目出现在本机侧栏的设备下，用起来与本机项目一样
（文件树、打开文件、终端、Agent、专家对话），界面全是本机的，只有数据经网络往来。终端与 Agent 跑在对方机器上。
不挂载、不嵌网页、不经中心服务器。

```text
本机前端（同一套界面）
  → src/lib/transport（唯一后端出口）：参数里有对方身份的调用发给那台设备（transport/device.ts）
      身份：路径 berth-device://<设备><对方路径>，终端 id berth-device://<设备>#<对方 id>，项目 id 取负
  → 协议客户端 transport/remote-line.js（与浏览器远程访问同一份；命令按 id 去重重发、事件流续传、终端专线）
  → 命令：本机 Rust 的 h2c 客户端 device_fetch（webview 对明文 localhost 只有 h1）；事件流与终端专线：页面直连
  → 本机回环端口（devices/workspace.rs，每设备一个）
  → 这台设备唯一的节点连接：berth_node::client::Client → ssh <目标> berth node stdio
  → 对方常驻 berth node serve 的隧道（Connect / Send / Shut）
  → 对方 GUI 的设备 socket remote.sock（remote/mod.rs，与浏览器远程访问同一个服务端）
```

- **协议与传输**（`src-tauri/device/berth-node`，帧格式写在 crate 文档）：握手带协议版本号，不一致即拒绝；
  消息带优先级（终端交互 > 普通 > 传输），大块切片让交互插队；基于时延的拥塞控制让非交互流量只用空闲带宽；
  按确认点续传；zstd 压缩；SSH 启动强制保活并支持实时 RTT 统计、指数退避（封顶 15s）与精确错误码分类。
  上线后通过已鉴权的 SSH 通道向远端发起 `QuicBootstrap`（`berth_node::quic`），交换临时 UDP 端口、一次性 Ed25519 自签证书 SHA-256 指纹与令牌，仅信任该精确指纹升级至 **QUIC** 传输；若远端不支持或 UDP 被拦截导致握手超时（≤ 2 秒），自动无感回退至当前 SSH 管道。性能保证由最差链路模拟测试证明（`cargo test -p berth-node`）。
- **一条连接**：每台设备一个节点会话，承载隧道（终端专线 Interactive、命令（h2c）与事件流 Normal、其余 Bulk）、概览等请求
  与文件传输（Bulk）；有按键时传输再让路几秒。拆成多条 SSH 反而互相抢链路。
- **节点请求**只剩对方 GUI 不运行时也要用的：设备概览（含打开的项目与 GUI 是否在运行）、添加项目、浏览目录、
  启动栏、传输。对方项目的内容一律走对方 GUI 的命令。
- **节点设备**：添加 / 检查设备时探测到对方 berth 即是，路径记在 `<数据目录>/devices/<id>/node.json`；
  探测不到的只能开 SSH 终端，提示装上 Berth；装上后「重新检测」即成为节点设备。
- **对方 GUI 没在运行**：侧栏提示，后台退避重连，打开后自动连上。
- **传输**：本机文件树拖到对方项目目录 → `device.transfer` → `berth_node::transfer::upload`
  （分块、断点续传、对方校验 sha256）。
- 对方的启动栏、服务商、Key 都是对方的；本机 Key 不外传。对方项目的标签页不写本机库（外键指向本机项目表）。

## 8. 数据存储

| 存储 | 内容 |
|---|---|
| SQLite | folders、conversations、tabs、model providers、session index 等 |
| keyring | provider/Git 等敏感密钥 |
| localStorage | UI panel、workbench layout、文件 tab 等客户端偏好 |
| `$BERTH_HOME` | Tool/Expert/Prompt/Skill/MCP 用户资产 |
| 项目 `.trellis/` | specs |
| 项目 `.berth/` | knowledge 等项目状态 |
| termd 内存/IPC | live session/window/pane/PTY |

SQLite 启动时先用单连接顺序执行 migration，再建立 runtime pool；已执行 migration 只能追加。
迁移 owner 是 `src-tauri/project/berth-project-core/`：GUI 的 `db::init_database`（先完成 pending
restore）与 CLI 的 `project ls` 都调用同一 `open::open_or_upgrade` 切口，任一侧都不得复制
SQL、迁移清单或 DTO。CLI 使用 `ExistingOnly`，从连接层强制 `mode=ro`，不设置 WAL、
不迁移、不进入 GUI 写连接池；旧 schema 报 `UpgradeRequired` 并指向 GUI，
缺库报 `Missing`。GUI 使用 `CreateIfMissing`，保留迁移与写连接池生命周期。数据实例（数据根 + 库文件名）由 `instance` 模块解析：`BERTH_DATA_DIR`
显式给 CLI 时按目录内实际存在的库判定，两个候选库并存则要求 `BERTH_DATA_FILE`，否则报歧义；
GUI 仍由 `db::database_file_name()` 提供库名，不声称 GUI 也消费了该 CLI 覆盖变量。

## 9. 事件与可靠性

`src-tauri/core/berth-core/src/event_bridge.rs`（桌面由 `src-tauri/src/event_bridge.rs` 桥接 Tauri，无头由 `HeadlessShell` 进程内分发至远程 SSE）定义 folder、conversation、tabs、workspace、terminal、
logs 等事件。事件是失效通知或流通道，不替代持久化事实。需要冷启动可靠性
的动作必须有 claim/snapshot/reload 路径，不能只依赖“刚好订阅到了事件”。

## 10. 高风险边界

- `src-tauri/core/berth-core/src/router.rs`：核心命令路由表（JSON / Raw 与重名防护）；
- `src-tauri/src/core_bridge.rs`：桌面窗口白名单校验与核心直调桥；
- `src-tauri/src/lib.rs`：桌面启动顺序与 12 条桌面专属 command；
- `src-tauri/terminal/cli/berth-cli/src/{serve.rs,mcp.rs}`：无头宿主与标准 MCP Server 入口；
- `src-tauri/core/berth-core/src/platform/paths.rs`：HOME/DATA 路径；
- `src-tauri/core/berth-core/src/event_bridge.rs`：跨窗口 / 远程事件；
- `src-tauri/core/berth-core/src/sessions/`：reader、索引和 identity reconcile；
- `src-tauri/project/berth-project-core/src/migration/`：不可逆历史；
- `src-tauri/core/berth-core/src/platform/keyring_store.rs`、`model_provider/secrets.rs`：密钥与 0600 文件回退；
- `src-tauri/core/berth-core/src/terminal/`、`src-tauri/terminal/`：daemon/SDK/PTY；
- `src/lib/transport/`：唯一业务 IPC 与 `isRemoteBrowser()` / `isHeadlessHost()`；
- `src/app/workspace/layout.tsx`：持久 surface 与全局 lifecycle；
- `src/lib/workbench/catalog.ts`：当前页面/panel 事实表。

## 11. 文档可信度

1. `AGENTS.md`：长期产品规则、红线和路由。
2. 本文：当前架构与数据流，必须给出源码入口。
3. `.trellis/spec/`：修改具体模块时的细粒度契约。
4. `docs/REMOVED.md`：历史；其中路径默认已经不存在。
5. README：当前用户可完成路径，不承担内部设计。
6. 无法定位到当前 source、test 或 manifest 的架构声明，应删除、标为待核验或移入待办，
   不得用推测补全。
