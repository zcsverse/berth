# Berth 多机运维与跨设备能力增量优化方案（务实版）

- **版本**：v2.1（最终定稿，冻结执行；不做推倒重来式重构）
- **日期**：2026-12-16
- **关联 Issue**：
  - [#2](https://github.com/zcsverse/berth/issues/2) `fix(cli): 优化 self-update 多服务重启、drop-in 冲突检测与 hub status 自动发现 data-dir`
  - [#4](https://github.com/zcsverse/berth/issues/4) `feat(headless): 推进「GUI 壳子 + CLI Server 核心」架构，补齐 berth serve 完整 Host API`
  - [#1](https://github.com/zcsverse/berth/issues/1) `feat(mesh): 在 CLI 与 MCP 中支持跨设备终端、状态查询与远程运维（controller 权限）`

---

## 1. 代码现状核查结论（为什么不做大重构）

经过逐文件核查现有代码库，**Berth 底层骨架其实已经相当成熟，并不需要推倒重构**：

1. **`berth serve` 已经复用完整 `berth-core`**：[serve.rs](src-tauri/terminal/cli/berth-cli/src/serve.rs) 已经挂载全部 `berth_core::router` 路由、拉起 `keep_mesh_inbound_running`、并已有 `host_lock::hold` 防单机双进程锁库。
2. **跨设备隧道已经复用统一通道**：[device.ts](src/lib/transport/device.ts) 已通过 `device_fetch`（h2c 隧道）复用同一份 `remote-line.js` 透传业务命令，并实现了终端高优道与批量低优道分流。
3. **现存真正的问题是局部缺口与运维硬编码**，而非底层推倒重来的架构问题。

---

## 2. 路由表边界标准：什么该进总表，什么只归桌面壳

按**是否依赖本机屏幕/窗口/系统托盘**一刀切，消除以后新增接口时的犹豫：

### 2.1 必须进 `berth_core::router`（桌面宿主与无头宿主 100% 共享）
只要注册在 [router.rs](src-tauri/core/berth-core/src/router.rs) 中，桌面端、无头端、远程浏览器自动同时可用：
- **已在总表的业务领域**（[commands/mod.rs](src-tauri/core/berth-core/src/commands/mod.rs)）：
  - 项目与空间：`folders`、`folder_commands`、`workspace_state`、`workspace_files`、`primary_tabs`
  - 终端与设备：`terminal`、`background`、`runtime_bridge`
  - Agent、工具与模型：`launchbar`、`tool_assets`、`model_provider`、`conversations`、`usage`、`plugin_views`
  - 文件、Git 与预览：`file_io`、`git`、`office`、`pdf_preview`、`preview_tools`、`current_document`、`editor_language_packs`
  - 协同、自动化与系统：`hub_sync`、`automations`、`todo_scheduler`、`quick_messages`、`backup`、`system_settings`、`logging`、`control`、`remote`
- **待补齐进总表（或无头宿主同步打通）的命令**：
  - `device_fetch`、`device_fetch_cancel`（跨设备代理转发，使无头宿主作为入口节点时也能转发到其他设备）
  - 盘点确认的无头端缺失业务路由（在第二步 `TASK-2.1` 中逐项核实并加防漂移单测锁死）

### 2.2 明确不进总表（仅归 Electron 桌面壳）
只保留物理上只能在有屏幕本机执行的 OS 能力：
- 窗口、外观、托盘、系统通知（`update_appearance_mode`、`set_tray_locale`、`update_traffic_light_position`、`send_notification`）
- 内置浏览器 UI 控制（`browser_action`）
- **桌面端原生对话框、本机剪贴板**（`electron-transport.ts` 的 `callDesktopCommand`）
- **桌面安装包更新器状态**（`app_update_state`）

### 2.3 路由表、CLI、MCP 三者关系（共享底层，面向不同使用者）
三者是同一套底层领域能力（`berth-core` / `berth-term-sdk` / `berth-node`）之上的 3 个门面：
- **`berth_core::router`**：面向 GUI / 远程浏览器，覆盖全部细粒度界面操作；
- **CLI（`berth-cli`）**：面向人 / Shell 脚本，覆盖终端、运维（`self-update`、`hub`）、组网命令；
- **MCP（[mcp.rs](src-tauri/terminal/cli/berth-cli/src/mcp.rs)）**：面向 AI Agent，在 `berth-cli` 内与 CLI 共用同一层底层调用与跨设备转发，但只暴露语义清晰、省 Token 的精选工具，不把上百个 UI 路由直接塞给 Agent。

---

## 3. 统一更新机制设计（底层按形态分治，上层体验 100% 统一）

### 3.1 为什么底层不能完全用同一种替换方式？
- **桌面端（Electron App）**：包含图形运行时与系统代码签名（macOS `.app` 公证 / Windows 安装包），必须走系统认可的桌面更新器整包更新。
- **无头节点（Linux 单二进制）**：零图形依赖，最稳、免 `sudo` 的标准方式是单二进制原子替换（`berth self-update`，与 `tailscale` / `gh` / `rustup` 一致）。

### 3.2 如何做到上层体验 100% 统一？
- **统一入口**：未来无论是 GUI 设备页还是 CLI `berth mesh update <device|--all>`，都走同一套「查版本 → 触发更新 → 校验生效」流程；
- **按节点形态自动分派**：
  - 无头节点 → 自动触发本机加固后的 `berth self-update`（自动重启本机所有 Berth 服务、绝不杀 `berth-termd`、检测 drop-in 冲突）；
  - 桌面端节点 → 明确标示为桌面安装版，由桌面应用更新器升级（不误替换安装包内置 CLI）。
- **核心前提**：正因为所有无头节点的手动更新和远程批量更新最终都落到 `berth self-update`，所以**第一步先加固 `berth self-update` 是整个统一更新体系的底座**。

---

## 4. 先讲清楚：要清理哪些代码？哪些代码**绝不能乱删**？

### 4.1 明确需要清理/收口的代码（共 3 处，精确到文件）

| 位置 | 当前问题（要清理的旧写法） | 收口后的目标形态 |
|---|---|---|
| [self_update.rs](src-tauri/terminal/cli/berth-cli/src/self_update.rs#L124-L148) | 硬编码 3 个 systemd unit（漏了 `berth-node.service`），重启成功即打印完成，不做 `ExecStart` / drop-in 冲突校验 | 清理硬编码列表，收口为：扫描本机运行中的 Berth 服务（严格排除 `berth-termd`）+ 校验 `ExecStart`（含 drop-in）与新二进制路径是否一致，不一致则明确告警 |
| [hub.rs](src-tauri/terminal/cli/berth-cli/src/hub.rs#L311-L349) | `berth hub status` / `devices` 未传 `--data-dir` 时只死读默认路径，自定义目录启动的 Hub 会误报 `unknown` / `0` 设备 | 收口 `resolve_hub_data_dir`：未显式传参时依次从运行中 Hub 进程、systemd unit 配置自动发现真实 `data_dir`，找不到再提示传 `--data-dir` |
| [serve.rs](src-tauri/terminal/cli/berth-cli/src/serve.rs#L85-L94) | `HeadlessShell::invoke` 对所有未进核心路由的命令一律返回 `not available on a headless Berth host`（例如缺失 `device_fetch` / `device_fetch_cancel` 跨设备代理及部分宿主路由） | 逐项核对并补齐无头宿主应支持的非 GUI 命令，用自动化测试锁死桌面宿主与无头宿主业务路由一致性 |

### 4.2 核查后确认**绝不能删**的代码（避免误伤）
- [remote-lite.ts](src/lib/transport/remote-lite.ts)：仅 62 行，是远程浏览器的省流量/轻量渲染开关，并非废弃协议层，**保留**。
- [node/mod.rs](src-tauri/terminal/cli/berth-cli/src/node/mod.rs)：SSH 接入模式的会话中继层（自动连接本机 `remote.sock`），**保留**。
- `berth-termd` 独立保活进程：保证升级宿主时不断开正在运行的终端与 Agent，**保留**。
- `berth-desktop-host` 与 `berth serve` 两个启动入口：共用同一套 `berth-core` 且已有 `host_lock::hold` 互斥锁，**暂不合并重构**。

---

## 5. 范围划分：现在确定做的 vs 暂时挂起不动的

### ✅ 现在 100% 确定要做（低风险、高收益、立即可落地）
1. **第一步（对应 Issue #2）**：修好 `berth self-update` 多服务重启与 drop-in 冲突检测 + `berth hub status / devices` 自动发现 `data-dir`。
2. **第二步（对应 Issue #4 的务实核查与补齐）**：核实 `berth serve` 当前到底缺哪些业务接口（补齐 `device_fetch` 及确认缺失的 Project/Space/Tools/Provider/Agent 接口），并加 1 个单测锁死“无头与桌面业务路由不漂移”。
3. **第三步（对应 Issue #1）**：在 CLI 与 MCP 层新增跨设备终端与运维能力（`berth terminal --device`、`berth mesh status / exec / update`、`berth_mesh_devices` 与 terminal MCP 工具支持 `device`），严格复用现有 `controller` 权限。

### ⏸️ 暂时挂起、不做大重构（等前三步用顺后再评估）
- 不强行全仓重命名 `berth-serve` / `berth-node` / `berth-desktop-host`（先在 `self-update` 里全部兼容，避免破坏现有机器部署）。
- 不合并 `berth-desktop-host` 与 `berth serve` 进程，不改单机互斥锁策略（保留现有 `host_lock::hold`）。
- 不动 Hub 架构定位，不改 `berth-termd` 进程模型。
- GUI 多设备并行分屏与状态缓存优化放到前三步稳定之后再单独评估。

---

## 6. 分步执行计划与验收标准

### 第一步：CLI 运维底座修复（Issue #2）
> **改动范围极小，仅限 `berth-cli`，零架构风险。**

- [x] **TASK-1.1**：`berth self-update` 多服务重启
  - 文件：[self_update.rs](src-tauri/terminal/cli/berth-cli/src/self_update.rs)
  - 实现：Linux 侧自动识别并重启本机所有运行中的 Berth systemd 服务（覆盖 `berth-hub.service`、`berth-serve.service`、`berth-node.service` 及自定义实例），严格排除 `berth-termd`。
  - 验收：同时启用 `berth-hub.service` 与 `berth-node.service` 时，执行 `berth self-update` 两者均重启且 `berth-termd` PID 不变。
- [x] **TASK-1.2**：systemd `ExecStart` / drop-in 冲突检测
  - 文件：[self_update.rs](src-tauri/terminal/cli/berth-cli/src/self_update.rs)
  - 实现：重启前/后通过 `systemctl [--user] show -p ExecStart -p DropInPaths` 校验服务实际执行路径是否与刚更新的 `current_exe` 一致；**不一致时不阻断本机其他正常服务重启，但向 stderr 打印醒目警告并明确列出 `.conf` 覆盖文件路径**。
  - 验收：存在指向旧二进制的 drop-in 时，升级输出明确告警而非静默报成功。
- [x] **TASK-1.3**：`berth hub status` / `devices` 自动发现 `data-dir`
  - 文件：[hub.rs](src-tauri/terminal/cli/berth-cli/src/hub.rs)
  - 实现：未显式传 `--data-dir` 时，自动从运行中的 Hub 进程参数 / systemd unit 配置发现真实 `data_dir`；未找到则回落默认目录并在无数据时提示可用 `--data-dir` 指定。显式传参始终优先。
  - 验收：`CARGO_BUILD_JOBS=4 cargo test -p berth-cli` 通过，覆盖自定义目录自动发现、显式覆盖、未找到提示 3 个场景。

---

### 第二步：无头宿主接口核查与补齐（Issue #4）
> **先查清真实缺口，只补缺的、不重构现有的。**

- [x] **TASK-2.1**：对比桌面宿主与无头宿主命令清单，产出精确缺口列表
  - 文件：[serve.rs](src-tauri/terminal/cli/berth-cli/src/serve.rs)、[berth-desktop-host/src/lib.rs](src-tauri/desktop-host/berth-desktop-host/src/lib.rs)
  - 验收：确认每个在无头端报错的业务命令（含 `device_fetch`、项目/空间/插件/Provider/Agent 启动），排除纯 GUI 原生命令（窗口、托盘、通知、剪贴板、内置浏览器）。
- [x] **TASK-2.2**：补齐无头宿主缺失的业务路由，并加自动化防漂移测试
  - 文件：`berth-core`、`serve.rs`、`berth-desktop-host/tests/frontend_commands.rs`
  - 验收：无头 Linux 节点可直接列出已有 `~/.berth` 项目与空间、查看插件与 Provider、启动 Agent；`cargo test -p berth-desktop-host` 与 `cargo test -p berth-cli` 通过。

---

### 第三步：CLI & MCP 跨设备终端与运维（Issue #1）
> **复用现有 mesh / iroh-relay 通道与 `controller` 权限，不新增底层协议。**

- [x] **TASK-3.1**：CLI `berth terminal` 支持 `--device <name|node_id>`（缺省为本机）
  - 覆盖：`ls / create / capture / send / close / attach`。
  - 验收：不传 `--device` 行为 100% 不变；`controller` 传 `--device` 可直接操作远端终端；非 `controller` 被拒绝。
- [x] **TASK-3.2**：CLI `berth mesh` 扩展运维命令
  - 覆盖：`berth mesh status`（标注 Hub 角色与基础资源）、`berth mesh exec --device <id> -- <cmd>`（带超时、输出截断与审计日志）、`berth mesh update <id|--all>`（触发远端第一步加固后的 `self-update`）。
  - 验收：主控端可一键查远端状态、执行诊断命令、远程升级节点且不断开远端终端。
- [x] **TASK-3.3**：MCP 工具层补齐跨设备能力
  - 覆盖：新增 `berth_mesh_devices`；为 `berth_terminal_list / capture / send` 增加可选 `device` 参数（默认本机），同步更新工具清单断言测试。
  - 验收：本机 Agent 可通过 MCP 查到全网在线设备并直接读取/操作远端设备终端。

---

## 7. 长期维护红线与未来演进护栏（方案冻结声明）

为避免后续反复调整架构，以下红线长期生效，本方案自 v2.1 起**冻结执行**（按「第一步 → 第二步 → 第三步」顺序推进，除非实测发现代码事实差异，否则不再改动大纲）：

1. **协议向前兼容**：线上协议字段只增不删、不改已有字段名，删除变体用 `Reserved<N>`，确保多台设备高低版本共存不崩溃。
2. **防路由漂移门禁**：第二步完成后，通过自动化测试强制保证除桌面壳白名单外，所有业务路由在桌面宿主与无头宿主 100% 一致。
3. **三类未来可渐进演进项（无需推翻当前架构）**：
   - 单机既跑常驻无头又开 GUI：当前保持 `host_lock::hold` 互斥；未来有强需求时局部升级为“GUI 优先复用本机已有宿主”。
   - 跨机大附件/全网索引同步：当前 Hub 保持极薄；未来按需单独扩展同步引擎，不影响 Node 与路由模型。
   - 终端冷恢复体验：当前保留 `berth-termd` 独立热保活（对用户透明隐藏）；未来可单独增强主机重启后的布局与历史画面恢复。
