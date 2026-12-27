# Berth

## 验证

- 开发态由用户常驻 `pnpm dev` + `pnpm electron:start`（Electron 壳负责窗口、内置浏览器、更新、剪贴板等原生能力，并拉起承载业务的 `berth-desktop-host`）；保存 `src-tauri/` 源码会自动增量编译并热替换宿主，保存 `electron/*.cjs` 会重启 Electron；不另起、不杀。
- 编译与运行输出：`berth terminal capture -t <dev 终端> --lines 60`。不对 workspace 并行或全量跑 cargo；单 crate 用 `scripts/cargo-scoped check|test -p <crate>`（在 `src-tauri/` 下是 `../scripts/cargo-scoped`），不直接跑 `cargo`：编译留在 Agent 终端里，内存压力高时 systemd-oomd 会连对话一起杀（如 `berth-desktop-host`、`berth-core`、`berth-cli`）。
- 隔离 Electron、直接跑编译出的程序、压力测试用 `scripts/capped <命令>` 限内存（默认 2G，`MEMORY_MAX` / `TIME_MAX` 可调），理由同上。
- 可以跑：单文件 `pnpm vitest run <file>`、`pnpm exec eslint <file>`、`node --test electron/*.test.cjs`、单 crate `scripts/cargo-scoped check|test -p <crate>`、pytest。一次一个。
- 打包与预览：`pnpm build` 静态导出后用 `pnpm electron:pack:linux` / `pnpm electron:build:linux`（由 `electron/scripts/prepare-host.cjs` 准备 `berth-desktop-host`、`berth-cli` 与 `out/`）。
- worktree 里只跑 pytest、`git diff --check`、`scripts/dev-trial cargo check|test -p <crate>`；运行时验证用 `scripts/dev-trial` 合进 dev 测。
- 细则：`docs/verification.md`。

## 红线

- Agent 启动失败不改 Berth，查 `~/.berth/tools/<id>/launch.js`、`launchbar.json`、`experts/`。
- 不按 Agent id 在 Rust 或 React 里分支；扩展契约字段。按接口协议（`anthropic` / `gemini` / `openai-chat`）分支不在此列。会话来源用插件 `sessions.json` 声明。
- 删除模块登记 `docs/REMOVED.md`；平时不读它。
- 密钥不硬编码，敏感信息经 `src-tauri/core/berth-core/src/platform/keyring_store.rs`。
- 用户能点到的操作必须走得完，不留死入口。
- 界面（含插件页面）不放说明、引导、"点这里做 X"之类的提示文字：空内容直接不显示，结果看得见的操作不弹成功提示，用法写进文档。
- 新增依赖或能力前先查现有依赖 / 平台 / 后端是否已覆盖。
- 同一份数据只有一个权威来源；缓存写明从哪派生、谁让它失效。长得像的代码不强行合并。
- 只做用户要的；能扩展现有入口就不开新入口。无 UI 的能力做成 MCP。

## 前端 `src/`

- 静态导出：禁止动态路由 `[param]`，用查询参数。
- 用户可见文本双语：`src/i18n/messages/en.json` + `zh-CN.json`。
- 调后端走 `src/lib/transport/`，不直接 `fetch`（eslint 把关）；桌面原生能力走 `src/lib/desktop/`，不在别处碰 `window.berthDesktop`。
- 模板字符串里 NUL 写 `\u0000`，不写 `\0` / `\x00`（SWC 会压成非法 `\00`，0.38.7 卡启动页；eslint 与 `scripts/check-out-js.mjs` 把关）。
- 侧栏视图选项只放顶栏：`SidebarHeaderTabs` / `SidebarHeaderActions` / `SidebarHeaderButton`。
- 阅读区页面的工具栏：宽控件（分页、筛选、搜索）用 `FileViewerToolbar`，图标开关用 `FileTabButton`（tab 栏右侧）；不放就不占位。通用文件操作由 `capabilities` 声明，不在 `file-workspace-header.tsx` 按 tab 类型分支。
- 列表用文件列表行，不用卡片；样式用主题 token。
- 新增设置页先考虑并入现有页；要加就同时改 `catalog.ts`、`settings-tab.ts`、`SETTINGS_PAGE_LOADERS`、双语 i18n。
- 新增命令：`commands.ts` 登记、`command-controller.tsx` 实现、补 `WorkspaceCommands.<id>` 双语。
- 启动 Agent / 新建终端都经 `openLaunchShelf`，不另做入口。

## Rust `src-tauri/`

- `src-tauri/` 是历史目录名，Tauri 壳已移除（桌面壳是 `electron/`）；线上命令形状沿用原 Tauri IPC（camelCase 参数），不改。

- 桌面壳（`electron/`）与 `berth-desktop-host` / 前端的桥接契约以 `electron/contracts.d.ts` 为唯一真源；改接口先改契约。
- Electron / `berth-desktop-host` 不启动 `berth` CLI 子进程复用逻辑，不做 GUI → CLI → GUI 回环；CLI 要桌面能力用 `berth-control-proto`。
- 路径只从 `src-tauri/core/berth-core/src/platform/paths.rs` 取；Electron 要用的路径由宿主握手下发（如 `logsDir`），不自行推导。dev 数据在 `~/.berth-dev`，不拷进 `~/.berth`。
- 用户资产（experts、prompts、skills、mcp、memory、tools、plugins、插件 `state/<id>`）只用 `berth_home_dir()` / `plugin_state_dir()`；`core.data_dir` 只放数据库、凭证、日志、socket、组网身份。正式版两者是不同目录，dev 里相同测不出来；`scripts/check-berth-home-paths.sh` 把关。
- 优先扩展已有 command；不新增 `tmp_*`、`*_v2`、`*_for_<task>`、一次性或无调用方的 command。新命令在所属领域 `routes!` 登记；前端调用的命令是否有处理方由 `berth-desktop-host` 的 `frontend_commands` 测试校验。
- 已执行的迁移不改，新增迁移 `m{YYYYMMDD}_{NNN}_{description}.rs`。

## 终端 `src-tauri/terminal/`

- PTY 和终端生命周期只归 termd；GUI / CLI 经 `berth-term-sdk` 调用。群成员 ACP 进程只归 `berth group watch`。
- 删协议命令：变体原位改 `Reserved<N>`，不删行、不复用编号（bincode 按位置编号）。
- 线上协议字段名、持久化键名不改。

## 插件 `src-tauri/tool/`

- 新能力优先 skill / MCP，其次现有接入点的 JSON + 脚本，最后才改 Rust/React。
- 新增启动栏静态控件只改 `launchbar.json` + `launch.js`。
- 解析不丢未识别字段；保存不用 DTO 重写整份文件。
- parser 里不放软链接、进程启动、网络请求。
- `launch.js` 只写会话临时目录，不写 Agent 全局配置。
- 枚举 / 启动插件走 `list_tool_asset_ids()` 与 `plugins::ensure_enabled`，不自己扫 `tools/`。

## 工作方式

- 注释用简体中文。
- 在 `~/Project/berth-dev`（dev 分支）改；`~/Project/berth`（main）只合并发布。
- 不擅自新建 worktree；没有对应方向就直接在 berth-dev 改。
- 知识库只在用户指定时读写，不主动写笔记。
- 发布流程：`docs/releasing/workflow.md`。

## 修问题

- 修根因不修表象：先用日志与代码证据定位产生现象的那处设计，在所有调用方共经的位置改；不靠调阈值、加特判、吞错误、降日志级别让现象消失。
- 根因定不了先补观测（让下次发生时日志能指出卡在哪一步），不按猜测改。
- 动手前查清被改函数 / 状态的全部调用方和对称路径（同类连接、同类命令一起看），避免修一处引出另一处。
- 每个修复留一条在旧逻辑下会失败的测试；交付写明哪些已验证、哪些未验证。
- 结构性改动先给诊断（证据）与方案，确认后分期做，每期可单独验证。
