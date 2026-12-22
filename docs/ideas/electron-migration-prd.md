# Berth Electron 迁移：PRD 与执行方案（v2.0）

> **文档版本**：v2.0（基于 [评审基线](./electron-migration-review.md) 全面修订）  
> **状态**：方案已修订，待进入 G0/G1（本轮不启动代码实现）  
> **平台顺序**：先打通 **macOS + Linux**，稳定验收后再补 **Windows** 打包与退役旧壳  
> **核心策略**：Electron 薄壳 + 独立 Rust 宿主（`berth-desktop-host`）+ 现有 `berth-core`/`termd`/React；先做最小纵向原型（G1）验证真实链路与输入稳定性，通过后再按 4 路并行（G2）。

---

## 0. 已确认决策（Q1–Q5）与三条演进线

### 甲方已拍板决策
- **Q1（试用版内置浏览器）**：允许 G3 内部试用版暂缺内置浏览器，但未就绪入口必须隐藏（不留死入口）；完整替代桌面版（G4）必须包含内置浏览器。
- **Q2 & Q5（数据隔离与旧壳保留）**：首轮试用使用独立测试数据目录与测试身份，绝不对真实用户数据双写；Windows 验收前保留旧 Tauri 壳，退役需单独审批。
- **Q3（远程提速与 750 MB 目标）**：与换壳发布解耦，作为独立线 B / C 推进，不默认阻塞 G4 发布；但换壳本身不得引入数据丢失、安全退化或明显内存/性能回退（试用期内存回退 ≤ 15%，正式版不高于旧壳基线）。
- **Q4（旧内置浏览器登录态）**：接受旧内置浏览器 Cookie/登录态无法安全迁移时重新登录，优先保证安全隔离。

### 三条独立演进线
- **线 A（主线，换壳稳定性与可恢复性）**：Electron 壳 + 独立 Rust 宿主 + 故障矩阵恢复 + macOS/Linux 发布（G0 → G5）。
- **线 B（独立线，远程多设备提速）**：排查并修复 `remote-line` 重连竞争与队列堆积，可在旧壳同步验证，不阻塞线 A。
- **线 C（独立线，内存治理）**：先测固定口径基线，再做 Tab 休眠与主 Renderer 瘦身（750 MB 为后续挑战值），不阻塞线 A。

---

## 1. 产品概述与范围边界

### 1.1 背景与问题
1. **CEF Mojo 输入断联**：macmini（v0.42.3 / CEF 154）发生 `blink.mojom.WidgetInputHandler` 拒绝 `Message 10`（`VALIDATION_ERROR_DESERIALIZATION_FAILED`），进程存活但所有输入永久失效。
2. **macOS 消息泵卡死**：v0.42.0 在 `cef::do_message_loop_work` 阻塞 AppKit 主线程 29.7 秒（系统 `.hang` 报告）。
3. **自维护底座成本过高**：当前维护了大量给 Tauri/CEF 擦屁股的胶水（`zcsverse/tauri` fork、`cef_focus.rs`、`file_drag.rs`、`tauri-transport.ts` 竞态绕行、2952 行 `browser.rs` 等）。

### 1.2 分阶段发布目标

| 里程碑 | 范围定位 | 可衡量成功标准 |
|---|---|---|
| **G1 最小原型** | macmini 可运行的纵向验证包 | 真实页面 → 已有项目 → 终端持续输出 → Reload 重附加 → 强杀 Main → 重启恢复；采集冷启动、内存、中文输入/切窗/休眠对照数据 |
| **G3 内部试用** | macOS + Linux 试用版（独立测试目录，可暂缺内置浏览器） | 工作区、Agent、Git、终端、文件、插件、设备、故障矩阵全通过；无死入口；内存较旧壳基线回退 ≤ 15% |
| **G4 正式发布** | macOS + Linux 完整桌面替代（含内置浏览器、正式签名、自动更新、旧数据迁移与回滚方案） | 冷启动（进程启动至主页面可交互）≤ 2.5s；Reload（触发至页面可交互且终端可输入）≤ 2s；两平台验稳（自动化故障压测 + macmini 日常自用 7 天无输入断联、无 >3s 主线程 hang）；内存不高于旧壳基线 |
| **后续优化（线 B/C）** | 远程提速 + 内存深度治理 | 断网 30s 恢复后 5s 内列表可用、每逻辑通道最多 1 有效连接 + 1 在途重连；内存冲击 ≤ 750 MB |
| **G5 平台补齐与退役** | Windows 打包/更新验收 + 旧壳下线 | Windows 全量验收通过后，经单独审批移除 Tauri 专属壳代码并登记 `docs/REMOVED.md` |

### 1.3 明确的不做事项（Non-goals）与精简红线
- ❌ **不重写** `berth-core`、`terminal/`、`device/`、`tool/`、`project/`、`provider/` 业务逻辑。
- ❌ **不重构** `src/` 业务页面 UI；不把业务逻辑搬进 Node.js，也不逐条复制业务 IPC。
- ❌ **不违反 GUI 不回调 CLI 红线**：不由 Electron 启动 `berth-cli serve`；抽共享宿主库，打包独立 `berth-desktop-host` 二进制。
- ❌ **禁止 1:1 翻译旧轮子（瘦身红线）**：
  - `cef_focus.rs`（215 行）、`core_bridge.rs`（361 行）、`event_bridge.rs`（12 行）、`terminal_tauri.rs`（56 行）、`tauri-transport.ts`（82 行）直接淘汰；
  - `browser.rs`（2952 行）禁止逐行照搬，先清理无调用分支，再基于 Electron 官方 `WebContentsView` 重写（目标 ~400–600 行）；
  - `update/state.rs` + `app_update.rs`（646 行）改用 `electron-updater`（目标 ~50 行）；
  - `file_drag.rs`（110 行）改用 `webContents.startDrag`（目标 ~15 行）。

---

## 2. 架构与五份核心契约草案

> **说明**：以下契约基于对 `src-tauri/` 与 `src/` 的静态代码审计；标注为`[待验证]`的行为须在 G0/G1 通过代码或原型实测确认，不把推断当作现有能力。

```mermaid
flowchart LR
    subgraph Electron["Electron 薄壳（electron/）"]
        Main["Main 进程\n(窗口/托盘/菜单/WebContentsView/拖拽/更新)"]
        Preload["Preload 桥\n(window.berthDesktop)"]
        Renderer["主页面 Renderer\n(现有 Next.js src/)"]
        BrowserView["WebContentsView\n(隔离分区, 无桌面桥)"]
    end

    subgraph Rust["独立桌面宿主（berth-desktop-host）"]
        Host["berth-desktop-host\n(共享宿主库, 仅 127.0.0.1:0)"]
        Core["berth-core / iroh mesh / SQLite"]
    end

    Termd["termd（独立拥有 PTY）"]

    Main -->|"spawn + stdin EOF 守护\nstdout 握手 JSON"| Host
    Main <-->|"DesktopRPC 双向通道\n(浏览器/窗口状态/外部打开)"| Host
    Host --> Core
    Core --> Termd
    Renderer -->|"DesktopPlatform IPC\n(仅可信主页面)"| Preload --> Main
    Renderer -->|"BusinessTransport + TerminalStream\n(HTTP/SSE/WS + 会话凭证)"| Host
    Main --> BrowserView
```

### 契约 1：`HostLifecycle`（宿主生命周期与托管）
- **二进制归属**：将 `src-tauri/terminal/cli/berth-cli/src/serve.rs` 的核心初始化逻辑抽为共享 crate（如 `berth-host-runtime`），由 `berth-cli serve` 与新二进制 `berth-desktop-host` 共用，严格遵守“GUI 不调用 CLI”约束。
- **监听边界**：`berth-desktop-host` 本地桌面端口**强制仅绑定 `127.0.0.1:0`**，绝不因桌面模式扩大远程监听（远程监听仍受原有密码/证书配置独立控制）。
- **握手与凭证分离（解决 R04 矛盾）**：
  - 启动参数显式传入 `--data-dir <dir>`、`--berth-home <dir>`（确保正式版核心数据与用户资产目录分离，符合 `paths.rs` 规范）与 `--protocol-version 1`。
  - 启动就绪后，向 `stdout` 输出单行 JSON 握手信息，包含 `protocol`、`hostVersion`、`port`、`bootstrapToken`（一次性兑换凭证，仅用于 Main 换取会话凭证）、`rpcToken`（DesktopRPC 专用）与 `pid`。
  - Main 使用 `bootstrapToken` 调用 `POST /__berth/local-session` 兑换长期受限的**会话凭证**（供主页面 HTTP/SSE/WS 使用，支持主动撤销与 Host 重启轮换），兑换后 `bootstrapToken` 立即作废。
- **启动超时、EOF 守护与重启熔断**：
  - 握手超时 10s（超时杀进程并展示可见错误）。
  - `berth-desktop-host` 监听 `stdin` EOF；Main 被强杀后 **≤ 1s** 退出并释放 `host_lock`，**不得误杀 `termd`**。
  - Host 意外崩溃时，Main 执行有限退避重启（30s 内最多 3 次），超过阈值熔断并提示用户，重启后更换端口与凭证，不盲目重放写操作。
- **测试与锁验证（G0 已核验）**：
  - `src-tauri/core/berth-core/src/host_lock.rs` 使用 `File::try_lock()`（POSIX `flock`）+ `DEVICE_SOCKET` 探测。进程被 `SIGKILL` 后 OS 内核立即自动释放文件锁，残留 `remote.sock` 返回 `ECONNREFUSED` 不会误判活进程；注：`take_over` 当前使用 `libc::kill`，G5 补 Windows 时需补跨平台终止实现。
  - `src-tauri/core/berth-core/src/platform/paths.rs` 原生已完整支持 `BERTH_HOME`（用户资产目录）、`BERTH_DATA_DIR`（核心数据目录）与 `BERTH_STATIC_DIR`，G1/G3 隔离试用零额外开发成本。

### 契约 2：`DesktopPlatform`（桌面原生能力 IPC）
隔离所有前端对 `@tauri-apps/*` 与 `__TAURI_INTERNALS__` 的非业务依赖，由 `preload` 仅向可信主页面暴露 `window.berthDesktop`：
- **窗口与标题栏**：显隐、最小化/最大化、关闭隐藏、几何状态持久化、自定义标题栏拖拽与边缘缩放（替代 `app-title-bar.tsx`、`window-resize-grips.tsx`）、原生菜单 `Reload Window`、托盘。
- **应用生命周期**：`getVersion()`、`exit()`、`relaunch()`（替代 `updater.ts`、`workspace-runtime-host.tsx`、`plugin-page.ts`）。
- **文件系统交互**：`openUrl`、`openPath`、`revealItemsInDir`、`openDialog`、`saveDialog`、`confirmDialog`（替代 `src/lib/platform.ts`）；`startFileDrag`（替代 `file_drag.rs`）；文件拖入事件订阅（替代 3 处 `getCurrentWebview().onDragDropEvent`）；`clipboardReadFiles` / `clipboardWriteFiles`（替代 `file_clipboard.rs`）。
- **通知、更新与窗口内事件**：`notify`（替代 `notification.rs`）；`update.{getState,check,perform,restart}`（替代 `app_update.rs`/`updater.ts`）；窗口内前端事件广播（替代 2 处 `api/event#emit`：分支切换/Git 日志）。
- **内置浏览器（P1）**：`browserAction(action, payload)`（面向主页面调用）。

### 契约 3：`BusinessTransport`（业务命令、二进制与事件订阅）
- 覆盖 `src/lib/transport/`：`call`（JSON `POST /__berth/invoke/<cmd>`）、`callRaw`（原始字节）、`subscribe`（`/__berth/events` SSE 或 `/__berth/events-ws`）、`device` 路由（替代 `src/lib/transport/device.ts` 中直接 `invoke("device_fetch")` / `device_fetch_cancel` 及 `__TAURI_INTERNALS__` 依赖，统一走本地 Host 的 `/__berth/device/<id>/...` 或等价本地端点）。
- **页面来源与建连路径（R04）**：
  - 开发环境：主页面来自 `http://127.0.0.1:<next-dev-port>`；打包环境：主页面来自自定义只读安全协议 `berth-app://app/`（或仅本机受控静态源）。
  - 两种环境下，`BusinessTransport` 统一向 `http://127.0.0.1:<host-port>` 发起 HTTP/SSE/WS 请求；**备选方案对比（G0 实测确认）**：
    - 方案 X（推荐）：受限直连 `127.0.0.1:<host-port>`，会话凭证通过 Main 拦截 `webRequest.onBeforeSendHeaders`（仅针对主页面 `webContentsId` + `127.0.0.1:<host-port>`）自动注入 `Authorization` / Cookie，**页面 JS 与外部网页均拿不到明文凭证**，且 WS/SSE/fetch/插件资源（`/__berth/plugin/<token>/...`）全链路零拷贝生效。
    - 方案 Y：全部经 Main 进程代理转发（隔离最彻底，但终端高频二进制帧多一次 IPC 拷贝）。
  - **G0 核验结论（已消除 `[待验证]`）**：
    - `remote-line.js` 在第 214/361/364/424 行硬编码了 `location.origin`（用于 `/__berth/events-ws`、`/device/` 和 `Cache Storage`）。
    - 同时前端约 20 个文件使用 `localStorage`（均为主题、面板布局、PDF 阅读位置等 UI 偏好，无核心业务数据）。若主页面直接加载自 `http://127.0.0.1:<随机端口>`，每次重启端口变化会导致 `localStorage` 丢失。
    - **定案**：主页面使用固定来源（打包环境注册自定义安全协议 `berth-app://app/` 或固定本地源），并在 `remote-line.js` 中将上述 3 处 `location.origin` 改为优先取 `options.base()`（兼容远程 Web 默认仍用 `location.origin`）；同时由 Main 的 `webRequest.onBeforeSendHeaders` 仅对主页面 `webContentsId` 注入会话凭证。这样**随机端口零冲突**、**`localStorage` 永不丢失**、**`events-ws` 与凭证隔离同时成立**。

### 契约 4：`TerminalStream`（终端数据流与恢复）
- 解除 `src/stores/terminal-runtime-store.ts`（第 404 行）对 `TauriTerminalStream`（依赖 Tauri `Channel`）的硬编码；Electron 桌面端统一使用基于 `/__berth/term` WebSocket 专线的 `RemoteTerminalStream`（与远程端共享协议实现）。
- **协议覆盖**：attach、输入写入、输出流与背压、resize、`received` 游标回放、回放溢出重同步（全量快照重拉）、unsubscribe 清理。
- **恢复验证**：Reload 或 Renderer 崩溃重建后，携带原 `session_id` 重新 attach 到 `termd`；PTY PID 不变，可回放区间无缺失/重复，一次性写操作不重复提交。

### 契约 5：`DesktopRPC`（Rust Host ↔ Electron Main 双向受控通道）
解决 R03 中 Rust 主动调用桌面的刚性需求（如 `lib.rs` 注册的 CLI 浏览器处理器、窗口可见性查询、`core_bridge.rs` 的 `start_browser_stream`）：
- **传输方式**：`berth-desktop-host` 与 Electron Main 之间建立一条独立的本地双向通道（WebSocket `ws://127.0.0.1:<port>/__berth/desktop-rpc` 或独立 Unix Socket/Named Pipe，由 `rpcToken` 鉴权）。
- **消息结构**：`{ id, caller: "main" | "cli" | "remote" | "plugin", method, params, timeoutMs }` + 流帧（用于 `start_browser_stream` 推帧）+ 取消帧 `{ id, cancel: true }`。
- **授权与降级**：
  - 按 `caller` 校验权限（复刻原有 CLI/远程/插件授权矩阵）；
  - Main 不可用或未就绪（如 G3 试用版暂缺内置浏览器）时，**有界失败**（立即返回 `UNAVAILABLE` 错误码，超时默认 5s，无悬挂 Future）。

---

## 3. 兼容性矩阵（基于静态源码审计，未分类 = 0）

| 入口 / 能力 | 调用者 | 现实现位置 | 新归属 | 权限边界 | 阶段 | 失败行为 | 验收方式 | 负责线 |
|---|---|---|---|---|---|---|---|---|
| 业务命令（Router 命中） | 主页面/远程/CLI | `berth-core` Router + `remote/mod.rs` | `berth-desktop-host`（`BusinessTransport`） | 会话凭证 | G1/G3 | 401/422 结构化错误 | 契约单测 + E2E | Agent A/C |
| 多设备请求与取消 | 主页面 | `src/lib/transport/device.ts` + `core_bridge.rs#device_fetch` | `berth-desktop-host` `/__berth/device/*` | 会话凭证 | G3 | 支持 `AbortSignal` 取消 | 设备路由单测 + 远端回归 | Agent A/C |
| 终端流（attach/输入/输出/resize） | 主页面 | `terminal-runtime-store.ts` + `tauri-terminal-stream.ts` + `terminal_tauri.rs` | `berth-desktop-host` `/__berth/term`（`TerminalStream`） | 会话凭证 | G1/G3 | 断线重连/溢出重同步 | 序号输出 + Reload/强杀测试 | Agent A/C |
| 全局事件订阅 | 主页面 | `tauri-transport.ts#subscribe` + `event_bridge.rs` | `berth-desktop-host` `/__berth/events(-ws)` | 会话凭证 | G1/G3 | 退订清理、断线补发 | 100 次 Reload 泄漏检测 | Agent A/C |
| 窗口管理/显隐/标题栏/缩放/托盘 | 主页面/用户 | `windows.rs` + `app-title-bar.tsx` + `window-resize-grips.tsx` | Electron Main（`DesktopPlatform`） | 仅可信主页面 | G1/G3 | 失败记日志，托盘兜底 | Playwright 窗口测试 | Agent B |
| 窗口可见性查询（Rust 主动） | Rust Host / CLI | `lib.rs:394` + `core_bridge.rs:70` | `DesktopRPC` (`window.isVisible`) | 仅内部 Host | G3 | Main 不可用返回 `false` | RPC 单测 | Agent A/B |
| 原生菜单 `Reload Window` | 用户 | 新增 | Electron Main（`DesktopPlatform`） | 仅原生菜单 | G1/G3 | 脏编辑拦截或草稿恢复 | 故障矩阵测试 | Agent B/C |
| 打开外部 URL/路径/目录、文件对话框 | 主页面 | `src/lib/platform.ts` | Electron Main（`DesktopPlatform`） | 仅可信主页面 | G3 | 返回取消/明确错误 | macOS/Linux 手动+自动测试 | Agent B/C |
| 文件拖出窗口 | 主页面 | `src-tauri/src/file_drag.rs` | Electron Main（`webContents.startDrag`） | 仅可信主页面 | G3 | 路径无效拒绝 | Finder/文件管理器实测 | Agent B |
| 文件拖入窗口 | 主页面（3 处组件） | `device-projects.tsx` / `file-tree-pane-drop.ts` / `aux-panel-file-tree-tab.tsx` | Electron Main/Preload 拖入桥（`DesktopPlatform`） | 仅可信主页面 | G3 | 非法路径忽略 | 3 处组件拖入回归 | Agent B/C |
| 文件剪贴板读写 | 主页面 | `src-tauri/src/file_clipboard.rs` | Electron Main（`DesktopPlatform`） | 仅可信主页面 | G3 | 空结果不抛未捕获异常 | macOS/Linux 剪贴板测试 | Agent B |
| 系统通知 | 主页面/Rust | `notification.rs` | Electron Main（`Notification`） | 仅可信主页面/Host | G3 | 无权限静默降级 | 通知触发测试 | Agent B |
| 插件页加载与版本号 | 插件 iframe | `plugin-page.ts` + `core_bridge.rs#page_protocol` + `remote/mod.rs` | `berth-desktop-host` `/__berth/plugin/<token>/*` + `DesktopPlatform.getVersion` | 沙箱 iframe，**无桌面桥/无宿主凭证** | G3 | 越权访问返回 403 | 插件加载与越权渗透测试 | Agent A/C |
| 桌面环境判定与 UI 适配 | 4 处组件 | `appearance-provider.tsx` / `appearance-settings.tsx` / `i18n-provider.tsx` / `detect.ts` | 统一 `DesktopPlatform.isDesktop()` | 只读 | G1/G3 | 降级为 Web 模式 | 无 `__TAURI_INTERNALS__` 启动测试 | Agent C |
| 分支切换/Git 前端事件广播 | 2 处前端 | `use-switch-to-branch.ts` / `aux-panel-git-log-tab.tsx` | `DesktopPlatform.emitLocal`（前端事件总线） | 仅当前窗口 | G3 | 无监听安全忽略 | Git 切换回归 | Agent C |
| 应用退出与重启 | 主页面 | `workspace-runtime-host.tsx` / `updater.ts` | `DesktopPlatform.exit` / `relaunch` | 仅可信主页面 | G3 | 退出前通知 Host 优雅关闭 | 退出无孤儿进程测试 | Agent B/C |
| 内置浏览器操作（页面调用） | 主页面 | `commands/browser.rs#browser_action` | Electron Main `WebContentsView`（`DesktopPlatform`） | 仅可信主页面，WebContentsView 隔离 | G4（G3 隐藏入口） | G3 隐藏入口；G4 完整实现 | `browser_action` 全量用例 | Agent D |
| 内置浏览器调用与推流（CLI/远程） | CLI / 远程设备 | `lib.rs:384` + `core_bridge.rs#start_browser_stream` + `remote/mod.rs` | `DesktopRPC` → Electron `WebContentsView` | 按 caller 鉴权 | G4（G3 返回 UNAVAILABLE） | 有界超时失败，无悬挂 | CLI + 远程浏览器流回归 | Agent A/D |
| 应用自动更新 | 主页面 | `updater.ts` + `app_update.rs` + `update/state.rs` | `electron-updater`（`DesktopPlatform`） | 仅可信主页面 | G4（macOS/Linux），G5（Win） | 失败可重试，更新前停 Host | 安装/升级/回滚演练 | Agent B |
| X11 焦点/Z-order hack | Linux 壳 | `src-tauri/src/cef_focus.rs` | **淘汰删除** | — | G5 清理 | — | Linux 焦点回归 | Agent B |

---

## 4. 功能需求（保留原 ID，按评审修订）

### 线 A：桌面稳定性与可恢复性（主线）
- [ ] **FR-001（独立 Rust 本地宿主）**：抽共享宿主库并构建 `berth-desktop-host`，实现 `HostLifecycle` 契约（`127.0.0.1:0`、握手凭证兑换会话凭证、stdin EOF ≤1s 退出、不误杀 `termd`、隔离数据目录参数）。
- [ ] **FR-002（Electron 薄壳与宿主托管）**：搭建 `electron/`，实现宿主拉起、握手、有限重启与熔断、安全隔离（`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、限制导航/弹窗/CSP、日志脱敏）。
- [ ] **FR-003（窗口、托盘与原生菜单）**：主窗口显隐/几何状态、托盘、原生菜单 `Reload Window`、退出前优雅关闭 Host。
- [ ] **FR-004（前端三层解耦适配）**：拆分并实现 `BusinessTransport`、`DesktopPlatform`、`TerminalStream`；完成 G3 试用必需清单（工作区、Agent、Git、终端、文件、插件、设备、双向拖放、退出）；无 `__TAURI_INTERNALS__` 全局对象可完整运行；保持旧 Tauri 壳与远程 Web 回归全绿。
- [ ] **FR-005（基础原生能力与双向 DesktopRPC）**：实现 `startFileDrag`、文件拖入桥、文件剪贴板、系统通知、文件对话框/外部打开，以及 `DesktopRPC`（窗口可见性、浏览器控制与推流的有界调用与授权校验）。
- [ ] **FR-006（内置浏览器 Phase 1：基础视图）**：基于 `WebContentsView` 重写 Tab 创建/关闭/布局/Z-order/导航（**不作为 G3 试用前提**，G3 阶段隐藏未就绪入口）。
- [ ] **FR-007（内置浏览器 Phase 2：会话与网络）**：Cookie/Partition 隔离（与主应用隔离、无桌面桥）、下载、代理、`setWindowOpenHandler`、DevTools。
- [ ] **FR-008（内置浏览器 Phase 3：自动化与反向流）**：`capturePage`、`executeJavaScript`、状态事件回传，以及经 `DesktopRPC` 支撑 CLI 与远程 `/__berth/browser-stream`。
- [ ] **FR-009（macOS + Linux 正式打包、签名与升级）**：测试包前置到 G1；正式 `electron-builder`（macOS codesign + notarize、Linux `.AppImage`/`.deb`）与 `electron-updater` 归 G4；完成旧数据兼容性演练与备份回滚流程。
- [ ] **FR-013（Windows 补齐与旧壳退役，G5）**：补齐 Windows 安装/更新/回滚验收；经单独审批后仅删除 Tauri 专属壳代码，保留 `src-tauri/` 下共享 Rust 模块并登记 `docs/REMOVED.md`。

### 线 C：内存治理（独立线，不阻塞 G4 发布）
- [ ] **FR-010（内置浏览器 Tab 降频与安全休眠）**：首版优先降频与手动休眠；自动卸载必须豁免未保存表单、活跃传输、媒体播放、自动化会话、固定页与用户排除站点（无法可靠判断时不销毁；脏表单检测认不出 React 受控输入与富文本，故自动卸载默认关闭）；验收同时检查数据、登录态、恢复耗时与物理内存。
- [ ] **FR-011（主页面 Renderer 内存治理）**：先建立固定口径基线（macOS 物理占用 / Linux PSS，冷启动、30 分钟、8 小时三时点）；试用期回退 ≤ 15%，正式版不高于基线，750 MB 作为后续优化挑战目标。

### 线 B：远程多设备提速（独立线，不阻塞 G4 发布，可在旧壳验证）
- [ ] **FR-012（远程重连竞争排查与提速）**：先按客户端/通道/连接代次建立追踪，区分正常接管与异常竞争；引入每逻辑通道单飞重连与退避、高频只读请求去重与快速失败、断线期 resize 合并。验收：断网 30s 恢复后 5s 内列表可用；每逻辑通道最多 1 有效连接 + 1 在途重连，无竞争循环、重复写入或 resize 风暴。

---

## 5. 故障恢复矩阵（R05，强制验收）

| 注入故障 | 必须验证的连续性标准 |
|---|---|
| 页面异常 / 手动 Reload | Host PID 不变；恢复工作区、焦点与订阅；脏编辑自动恢复或手动重载前阻止丢失；分别记录“界面可交互”与“会话可输入”耗时 |
| Renderer 崩溃 | 自动重建主页面；基于持久化草稿恢复（不依赖退出回调）；重新附加原 `termd` 终端 |
| Host 崩溃 | 有限重试（30s ≤3 次）、熔断与可见错误；重新握手更换端口与凭证、重建订阅；不盲重放写操作 |
| Main 被 `SIGKILL` 强杀 | ≤ 1s 专属 Host 退出且 `host_lock` 释放；**不误杀 `termd`**；重启后可恢复原会话 |

**统一验证脚本要求**：使用带序号持续输出 + 交互式程序 + 一次性写入标记验证 `session_id` 与 PTY PID 不变、可回放区间无缺失/重复、写操作不重复；超出回放区间触发全量重同步；连续 Reload 压测（20～100 次）检查订阅数、连接数、FD 与进程零泄漏。

---

## 6. 数据兼容与安全隔离（R04 / R06）

- **目录策略**：
  - Dev 使用独立目录；G1/G3 试用强制使用独立测试数据目录与测试身份（不碰 `~/.berth` 与正式 `data_dir`）；
  - 正式版严格区分 `berth_home_dir()`（用户资产）与 `data_dir`（数据库/凭证/日志/socket/组网身份），两套目录在测试环境必须显式分离验证。
- **旧源状态盘点（G0 产出）**：盘点旧 `tauri.localhost` 下的 `localStorage`、IndexedDB、插件状态与 Cookie；明确可迁项、须重登项（Q4 已接受旧内置浏览器重登）与降级阻塞项；正式切换前自动备份并演练回退（旧壳 → 新壳写入 → 旧壳回退逐项比对）。
- **安全红线**：主页面来源白名单 + IPC 发送方校验；外部网页与插件 iframe 隔离分区，禁止继承 `window.berthDesktop` 或宿主凭证；日志/诊断/错误报告自动脱敏所有 Token。

---

## 7. G0–G5 分阶段执行与门禁计划（替代原直接四路并行）

| 阶段 | 依赖 | 负责人 | 核心任务与交付物 | 验证方法 | 继续 / 停止门禁（失败处置） |
|---|---|---|---|---|---|
| **G0 审计与基线** | 无 | 主 Agent | 1) 完善兼容性矩阵（未分类=0）；2) 输出 5 份可运行契约草案；3) 核验 `remote-line.js`、`host_lock`、`paths.rs` 待验证项；4) 采集旧壳在 macmini 的内存/启动/输入基线 | 静态代码审计 + 实机基线脚本 | **停止条件**：存在未归属入口或未确认高危数据兼容项则不进 G1 |
| **G1 最小纵向原型** | G0 | 1 路全栈 Agent | 构建可在 macmini 运行的最小 Electron 测试包：独立 `berth-desktop-host` + Main + 极薄前端适配；跑通“真实页面 → 已有项目 → 终端持续输出 → Reload 重附加 → 强杀 Main → 重启恢复” | macmini 对照实测（中文输入法、切窗、休眠唤醒、高频输出、冷启动与内存） | **停止条件**：核心链路不稳定、出现输入故障或强杀留孤儿/误杀 `termd` → 立即暂停，不展开 G2 并行 |
| **G2 并行迁移** | G1 通过并冻结 5 份契约 | 4 路并行 Agent（A 宿主鉴权 / B Main 原生能力 / C 前端设备终端 / D 浏览器） | 1) A/B 共同验证 `DesktopRPC`；2) B 提供窗口夹具后 D 联调 `WebContentsView`；3) A/C 共同验证前端三层解耦与设备/插件路由；4) 同步执行“禁止 1:1 翻译旧轮子”瘦身红线 | 各线契约测试 + 旧壳/远程 Web 回归测试 + Playwright E2E | **失败处置**：任何契约变更须先停下评审更新文档，严禁私自改接口 |
| **G3 内部试用** | G2 试用必需项完成 | 主 Agent + 甲方实测 | macOS + Linux 独立测试目录试用包；验证工作区、Agent、Git、终端、文件、插件、设备、R05 故障矩阵；未就绪浏览器入口隐藏 | 故障矩阵自动化脚本 + macmini 日常自用 | **停止条件**：出现数据损坏、安全越权、死入口或内存回退 >15% → 阻塞进 G4 |
| **G4 正式发布** | G3 + 浏览器完整迁移 | 主 Agent + 打包线 | 完成 FR-006～009（内置浏览器全量 + macOS 签名公证 + Linux 打包 + `electron-updater`）；演练旧数据备份/迁移/回退；两平台验稳 | 安装/升级/回滚演练 + 7 天验稳报告（含计时点与样本量） | **停止条件**：旧壳回退验证失败或签名/升级存在阻塞项 → 暂缓替换正式版 |
| **G5 平台补齐与退役** | G4 | 主 Agent | 补齐 Windows 打包/更新/回滚验收；经甲方单独批准后仅删除 Tauri 专属壳实现（保留 `src-tauri/` 共享 Rust 模块），登记 `docs/REMOVED.md` | Windows 全量验收清单 + `scripts/check-berth-home-paths.sh` | **失败处置**：Windows 未验收前继续保留旧壳 |

*(注：线 B `FR-012` 与线 C `FR-010/011` 作为独立任务单，在 G0 采完基线后即可并行/择机推进，不阻塞 G1–G4 主线。)*

---

## 8. 评审项回填表（R01–R12）

| 评审 ID | 对应 FR | 对应阶段 / TASK | 核心测试方法 | 处置结论 / 延期理由 |
|---|---|---|---|---|
| **R01** | FR-001 | G0, G1, G2-A | 兼容性矩阵全量归属核验 + `berth-desktop-host` 单测（仅监听 `127.0.0.1:0`） | **已采纳**：抽共享宿主库，独立打包 `berth-desktop-host`，遵守 GUI 不调 CLI 红线 |
| **R02** | FR-004 | G0, G2-C, G3 | 无 `__TAURI_INTERNALS__` 启动回归 + 旧壳/远程 Web 回归 | **已采纳**：拆为 `BusinessTransport` / `DesktopPlatform` / `TerminalStream` 三层并完成 18 处源码审计 |
| **R03** | FR-005, FR-008 | G0, G2-A/B/D, G4 | `DesktopRPC` 授权与超时单测 + CLI/远程浏览器流回归 | **已采纳**：新增双向 `DesktopRPC` 契约，G3 阶段未就绪浏览器返回有界 `UNAVAILABLE` |
| **R04** | FR-001, FR-002 | G0, G2-A/B, G3 | 401/403 越权测试、非法来源测试、日志脱敏检查 | **已采纳**：拆分一次性握手凭证与可轮换会话凭证，采用 Main 注入凭证方案（G0 核验 `remote-line.js`） |
| **R05** | FR-001～004 | G1, G3, G4 | 4 类注入故障自动化矩阵 + 序号输出/一次性写入校验 + 连续 Reload 压测 | **已采纳**：完整纳入第 5 节故障矩阵，分别统计界面可交互与会话可输入耗时 |
| **R06** | FR-009, FR-013 | G0, G3, G4 | 独立测试目录隔离测试 + 旧→新→旧回退逐项比对 + 锁冲突演练 | **已采纳**：Q2/Q4/Q5 已拍板，G3 严格隔离测试数据，G4 切换前备份并演练回退 |
| **R07** | 全部 | G0 → G1 → G2 | G1 macmini 纵向原型门禁通过后方解锁 G2 | **已采纳**：彻底取消“30 分钟锁契约直接四路并行”，改为先 G1 原型再 G2 并行 |
| **R08** | FR-002, US-001 | G1, G4 | 同机（macmini）同负载对照旧壳与原型（中文输入、切窗、休眠、高频输出） | **已采纳**：纳入 G1/G4 实机对照验收，原故障未复现时明确记录证据边界 |
| **R09** | FR-011 | G0, 线 C | 固定负载与 3 时点采样（macOS 物理占用 / Linux PSS） | **已采纳**：Q3 已拍板，正式版不高于基线（试用 ≤+15%），750 MB 调整为线 C 后续挑战值 |
| **R10** | FR-012 | 线 B | 通道级追踪 + 模拟断网 30s 恢复测试（≤5s 恢复、单飞无竞争循环） | **已采纳**：Q3 已拍板，独立线 B 推进，放弃把 `takeover = 0` 当唯一硬指标 |
| **R11** | FR-010 | 线 C | 表单/媒体/下载/自动化豁免测试 + 登录态与恢复耗时验收 | **已采纳**：首版先做降频与手动休眠，自动卸载带严格豁免白名单 |
| **R12** | FR-004, FR-006, FR-009 | G1, G3, G4, G5 | 区分试用必需清单、原型测试包与正式签名发布阶段 | **已采纳**：测试包前置到 G1，浏览器不阻塞 G3，两平台验稳归 G4，Windows 与旧壳清理归 G5 |


---

## 9. G0 审计实证与旧壳基线快照（2026-12-14）

### 9.1 四项技术核验结论（`[待验证]` 已清零）
1. **`remote-line.js` 与 `localStorage`**：确认 `remote-line.js` 有 3 处硬编码 `location.origin`；确认前端 20 处 `localStorage` 均为 UI 偏好/本地缓存（无核心业务数据）。已定案为“固定主页面源 + `remote-line.js` 支持 `options.base()` 覆盖 + 随机端口 `127.0.0.1:0`”。
2. **`host_lock.rs` 锁释放**：基于 `File::try_lock()`，POSIX 下 `SIGKILL` 立即释放无死锁；Windows 跨平台 `take_over` 留至 G5 补齐。
3. **`paths.rs` 目录隔离**：原生支持 `BERTH_HOME`、`BERTH_DATA_DIR`、`BERTH_STATIC_DIR`，G1/G3 可直接物理隔离测试目录。
4. **宿主入口拆分**：遵守 `AGENTS.md`（GUI 不调 CLI），从 `berth-cli/src/serve.rs` 抽取共享宿主初始化库，打包独立 `berth-desktop-host`。

### 9.2 macmini 旧壳内存基线（`berth-gui` v0.42.3 / CEF 154）
- **采样时间**：`2026-12-14 01:44:24 -0800`（已持续运行 `1h 44m`）
- **设备**：`zcsdeMac-Mini`（macOS `27.2.1`，ARM64）
- **进程树 RSS（不含外部 `berth-cli` 守护进程）**：

| 进程 | PID | RSS | 备注 |
|---|---:|---:|---|
| `berth-gui`（Main） | 98956 | 284.7 MB | CPU 2.9% |
| `Helper (Renderer)` 主页面 | 99326 | **1,112.2 MB** | 运行 1h44m 从 471 MB 膨胀至 1.1 GB，CPU 15.5% |
| `Helper (GPU)` | 99318 | 243.2 MB | CPU 4.6% |
| `Helper (NetworkService)` | 99319 | 71.4 MB | — |
| `Helper (Renderer)` 副页面 | 99328 | 70.5 MB | — |
| `Helper (StorageService)` | 99321 | 58.1 MB | — |
| **合计（6 进程）** | — | **1,840.1 MB** | 另有 `termd` 25.7 MB、`node serve` 24.6 MB |
