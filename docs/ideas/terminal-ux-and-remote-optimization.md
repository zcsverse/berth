# Berth 终端交互与远程体验优化方案

- **版本**：v0.1（草案）
- **状态**：待确认优先级与一期范围
- **参考标杆**：`stablyai/orca`（终端前后端架构、交互细节与远程/移动端协同设计）
- **适用范围**：Berth 桌面端（Electron + `berth-desktop-host`）、远程浏览器（桌面/移动端）及多设备终端（`berth-device://`）

---

## 1. 背景与现状评估

### 1.1 Berth 终端已有优势（保持不动摇）
- **独立 Rust 守护进程与二进制流**：`berth-term-server`（`termd`）独立托管 PTY，TV2 二进制协议 + 序号防乱序 + `sinceSeq` 断点续传，GUI 重启不断连。
- **远程与弱网底层优化**：首屏优先（`viewportOnly`）+ 500 行分页懒加载历史（`terminal-history-loader.ts`）、远程浏览器预测回显（`predictive-echo.ts`）、移动端软键盘平移与额外键行（`mobile-terminal-keys.tsx`）。
- **渲染与布局治理**：WebGL 上下文池 LRU（`MAX_CONTEXTS = 6`）与图集清理（`terminal-webgl.ts`）、布局事务防 Resize 风暴（`terminal-resize-coordinator.ts`）、OSC 9;4 / 9 / 777 Agent 状态感知。

### 1.2 对照 Orca 的核心体验短板
当前 Berth 的底层性能很扎实，但在**日常高频操作**与**远程/移动端顺手程度**上存在明显缺口：
1. **缺少基础检索与跳转能力**：无终端内搜索（`Cmd/Ctrl+F`）；报错路径 `src/foo.ts:42` 无法直接点击打开，必须先划选再右键（触屏/远程尤其困难）。
2. **远程与 AI Agent 交互卡点**：HTTP 远程下剪贴板降级为单行 `window.prompt()` 会压扁多行内容；无法直接粘贴/上传截图路径给远端 CLI Agent；后端已捕获的 OSC 52 剪贴板未接通前端；多端同时看一个终端时手机窄屏会挤坏桌面端列宽。
3. **操作闭环不完整**：空白处右键无菜单；上翻看日志无「回到底部」按钮；Resize / 横竖屏易跳丢阅读位置；移动端缺少 `⇧Enter` 换行和快捷命令发送；弱网断连缺少轻量状态与一键重连。
4. **多 Agent 并发与 Shell 集成尚未打通**：`writer.rs` 中 `OSC 133` 为空实现；高并发多终端输出时缺少前台小输出旁路与前端帧预算调度。

### 1.3 业务目标（可衡量）
- 补齐现代终端高频操作（搜索、路径直达、右键菜单、字号缩放、回到底部、安全粘贴、截图传路径），桌面与远程浏览器一致可用。
- 远程/移动端核心交互闭环：多行粘贴不丢换行、截图/选图可直传远端 Agent、OSC 52 远程复制直达本机、手机查看不破坏桌面端 PTY 排版。
- 保持既有 `termd` + TV2 架构与 WebGL 显存上限，不引入性能回退。

### 1.4 明确的不做事项（Non-goals）
- 不替换 Rust `termd` 守护进程或改用 Node.js + `@xterm/headless` 重写后端。
- 不破坏现有 TV2 线上协议字段名、持久化键名及 `berth-term-ipc` 枚举编号。
- 界面不添加引导文案、使用说明或冗余成功 toast；空/默认状态不占位。
- 自由分屏树（Split Pane）与磁盘冷恢复列为 P2 独立评估，不阻断一期体验优化交付。

---

## 2. 功能需求

### P0 - 高频日常与远程刚需（建议一期优先落地）

- [ ] **FR-001：终端内搜索（`Cmd/Ctrl+F`）**
  - 集成 `@xterm/addon-search`，提供紧凑浮动搜索条（大小写敏感、正则切换、匹配计数、`Enter`/`Shift+Enter` 与 `Cmd/Ctrl+G` 导航、`Esc` 关闭）。
  - 参考 Orca `TerminalSearch.tsx`：显式配置高对比度匹配高亮与 overview ruler 标记，关闭时调用 `clearDecorations()` 并清理残留选区。
  - 验收标准：在桌面与远程浏览器均可触发与关闭，深色/浅色主题下高亮清晰可见，关闭后无残留高亮或选区。

- [ ] **FR-002：文件路径与报错行号一键直达**
  - 在 `src/components/terminal/terminal-view.tsx` 注册自定义 xterm `ILinkProvider`（及 OSC 8 链接支持），复用 `src/pointer/file-open-resolver.ts` 解析 `path:line:col`、`#L12` 等格式，桌面 `Cmd/Ctrl+Click`、触屏轻点直接在阅读区打开并定位行号。
  - 参考 Orca `pane-lifecycle.ts`：Link provider 注册需加异常保护（防超长折行触发 `RangeError`），且新输出写入时清理 linkifier 悬停缓存，避免滚屏后误点旧位置。
  - 验收标准：常见编译/测试报错堆栈路径可直接点击打开对应文件行号；高吞吐滚屏时无异常崩溃或错位高亮。

- [ ] **FR-003：远程多行粘贴降级 + 图片粘贴/选图转远端路径**
  - 远程 HTTP 非安全上下文无 `navigator.clipboard.readText` 时，用多行 `<textarea>` 弹窗替代 `window.prompt()`（`src/components/terminal/mobile-terminal-keys.tsx`），完整保留多行换行。
  - 参考 Orca `terminal-clipboard-paste.ts`：桌面粘贴剪贴板图片或移动端选图时，自动落盘为会话临时文件（本地或远端目标设备），并将按目标 shell 转义后的文件路径写入终端。
  - 验收标准：HTTP 远程下可原样粘贴多行代码；粘贴截图后终端收到有效临时文件路径，CLI Agent 可直接读取该图片。

- [ ] **FR-004：打通 OSC 52 远程剪贴板**
  - 前端消费后端 `src-tauri/terminal/daemon/berth-term-engine/src/screen/writer.rs` 已捕获的 `TerminalPassthrough::clipboard`（OSC 52），写入本机剪贴板；HTTP 远程下自动降级 `execCommand('copy')` 兜底。
  - 验收标准：远端 tmux / vim / CLI 工具触发 OSC 52 复制后，本地剪贴板 500ms 内可粘贴出对应文本。

- [ ] **FR-005：空白处右键菜单、回到底部按钮与桌面字号缩放**
  - 扩展 `src/pointer/provider.tsx` 与 `src/pointer/adapters/terminal.ts`：无选区右键弹出终端基础菜单（粘贴、全选、清屏、重置终端），保留全屏 TUI 鼠标追踪分权（`Shift+右键` 强制宿主菜单）。
  - 视口上翻离开底部时，右下角显示极简 `↓` 按钮，点击平滑滚动到底部，在底部时自动隐藏不占位。
  - 桌面端补齐 `Cmd/Ctrl + +/-/0` 独立调整终端字号（不改全局 UI 缩放）。
  - 验收标准：空白处右键与 TUI 鼠标模式互不冲突；上翻即现、回底即隐；字号缩放即时生效且触发重新 fit。

- [ ] **FR-006：Bracketed Paste 安全加固与 Kitty Keyboard 换行支持**
  - 参考 Orca `terminal-bracketed-paste.ts`：粘贴内容中内嵌的 `\x1b` 做安全消毒（防止 `\x1b[201~` 提前闭合 bracketed paste 引发命令注入）；处理 `Ctrl+C` 中断前台程序后残留脏 `bracketedPasteMode` 导致粘贴出现 `200~`/`201~` 的问题。
  - 参考 Orca `pane-terminal-options.ts`：评估启用 xterm `vtExtensions: { kittyKeyboard: true }`，让支持 Kitty 协议的 CLI Agent / TUI 精确区分 `Shift+Enter`（换行）与 `Enter`（提交）。
  - 验收标准：含 `\x1b[201~` 的测试文本粘贴不触发意外执行；支持的 CLI Agent 中 `Shift+Enter` 稳定换行。

---

### P1 - 远程多端协同 & 多 Agent 深度体验（建议二期落地）

- [ ] **FR-007：多端同看终端的尺寸策略（防手机挤变形）**
  - 参考 Orca `mobile-fit-overrides`：当远程/移动端查看桌面端正在使用的终端时，支持切换「接管尺寸（跟随当前屏宽 resize PTY）」与「保持原尺寸（不发 resize，本地缩放或横向滚动查看）」。
  - 验收标准：手机端以“保持原尺寸”打开桌面活跃终端时，桌面端 PTY 列数与排版 0 变化。

- [ ] **FR-008：移动端额外键行补强**
  - 在 `src/components/terminal/mobile-terminal-keys.tsx` 补齐 `⇧Enter`（换行不提交）、常用控制键（`^D` / `^L` / `Home` / `End`）及轻量快捷命令发送入口（支持高频短语一键发送）。
  - 验收标准：手机浏览器在 Claude Code / Codex 输入框点 `⇧Enter` 换行而不提交；不触发软键盘收起。

- [ ] **FR-009：远程断连 / 弱网轻量状态与一键重连**
  - 在 `src/lib/terminal/remote-terminal-stream.ts` 与 `terminal-view.tsx` 暴露连接态，断连/重连中在终端角落展示极简状态指示与一键重连/强制快照刷新按钮，恢复后自动消失。
  - 验收标准：切网或手机切后台恢复后，用户可明确感知断连状态并可在 1 次点击内触发重连与快照同步。

- [ ] **FR-010：Resize 滚动位置 Marker 锚定**
  - 参考 Orca `pane-fit.ts`：在 `src/lib/terminal/terminal-resize-coordinator.ts` 触发 fit 前，当用户正停留在历史回滚位置时，用 xterm Marker 锚定当前顶行，reflow 完成后自动滚回锚点行。
  - 验收标准：上翻看历史日志时拖拽分栏或切换手机横竖屏，阅读内容不跳飞。

- [ ] **FR-011：OSC 133 / 633 Shell 集成落地**
  - 补全 `src-tauri/terminal/daemon/berth-term-engine/src/screen/writer.rs` 中 `osc_shell_integration` 空实现，解析命令边界与退出码（`133;A/B/C/D`），填充 `lastUserCommand`。
  - 衍生能力：提升 Agent 完成/空闲状态判定准确率（减少幽灵未读）、支持命令块上下跳转、失败命令标记与一键将失败输出发给 Agent。

- [ ] **FR-012：多 Agent 高并发流控与后台瞬态事实增强**
  - 参考 Orca `daemon-stream-data-batcher.ts`、`pane-terminal-output-scheduler.ts`、`daemon-background-transient-facts.ts`：
    - 后端增加小输出旁路（前台打字回显优先，不被后台大输出阻塞）；
    - 前端写入队列增加单帧时间预算（如 8ms）与前后台分级 drain，并加 DEC 2026 同步输出防冻结上限；
    - 隐藏终端暂停交付期间确保保留 bell / OSC 133 等瞬态事实，并防止后台进程阻塞在等待 DSR/DA 查询应答上。

- [ ] **FR-013：DEC Mode 2031 暗亮色主题联动**
  - 追踪终端内应用对 DEC Mode 2031 的订阅，在 Berth 切换浅色/深色主题时自动推送 CSI 997 通知，使 Neovim / 现代 CLI TUI 同步切换配色。

---

### P2 - 架构级演进项（独立评审后再决定）

- [ ] **FR-014：终端内自由分屏树（Split Pane）** — 评估是否在现有「`files` / `files-split` / `conversation`」三栏模型之外，引入类似 Orca `pane-manager.ts` 的命令式 DOM 二叉分屏树（任意拆分、无损拖拽重排、单窗格最大化）。
- [ ] **FR-015：终端会话重启冷恢复** — 评估 `termd` 增量 Checkpoint 落盘，支持机器或 daemon 重启后恢复历史输出快照。
- [ ] **FR-016：终端个性化配置扩展** — 补齐 `src/hooks/use-appearance.ts` 中光标样式/闪烁、独立终端配色主题（可选兼容 Ghostty/Warp 主题导入）、选中即复制（Copy on Select）、scrollback 上限及快捷键冲突策略（App 优先 / 终端优先）。

---

## 3. 技术落点与 Berth 红线约束

### 3.1 关键涉及模块
| 方向 | 前端落点 | 后端落点 |
|---|---|---|
| 搜索 / 链接 / 粘贴 / 字号 / 回底 | `src/components/terminal/terminal-view.tsx`、`src/pointer/file-open-resolver.ts`、`src/pointer/provider.tsx` | 图片临时文件落盘复用现有文件/终端传输通道 |
| 远程与移动端交互 | `src/components/terminal/mobile-terminal-keys.tsx`、`src/lib/terminal/remote-terminal-stream.ts`、`src/lib/terminal/terminal-resize-coordinator.ts` | `src-tauri/core/berth-core/src/terminal/attach.rs`（多端 resize 策略） |
| OSC 52 / 133 / 流控 | `src/stores/terminal-runtime-store.ts`、`src/lib/terminal/agent-panes.ts` | `src-tauri/terminal/daemon/berth-term-engine/src/screen/writer.rs`、`src-tauri/core/berth-core/src/terminal/stream.rs` |

### 3.2 红线检查清单
- 调后端统一走 `src/lib/transport/`，桌面原生能力走 `src/lib/desktop/`。
- 优先扩展现有 command 与路由，不新增 `tmp_*` / `*_v2` 临时接口。
- 所有新增用户可见文案同步写入 `src/i18n/messages/en.json` 与 `zh-CN.json`；界面不放引导说明文字，可见结果不弹多余 toast。
- 新增工具栏/图标开关遵循 `FileViewerToolbar` / `FileTabButton` 规范，默认态不占位。
- 若涉及 `berth-term-ipc` 协议变更，禁止删除或复用枚举位，只允许追加或原位 `Reserved<N>`。

---

## 4. 建议迭代节奏

1. **阶段 A（P0 核心体验补齐）**：FR-001（搜索）+ FR-002（路径点击直达）+ FR-005（空白右键/回到底部/桌面字号缩放）+ FR-006（安全粘贴与 Kitty `Shift+Enter`）。
2. **阶段 B（P0 远程与 Agent 剪贴板闭环）**：FR-003（HTTP 多行粘贴 + 截图传路径）+ FR-004（OSC 52 远程剪贴板）。
3. **阶段 C（P1 远程多端与移动端增强）**：FR-007（多端尺寸锁）+ FR-008（移动端额外键行）+ FR-009（断连状态与重连）+ FR-010（Resize 锚定）。
4. **阶段 D（P1 引擎与多 Agent 深度能力）**：FR-011（OSC 133）+ FR-012（高并发流控）+ FR-013（Mode 2031）。

---

## 5. 开放问题（待决策）

- [ ] **Q-001**：一期是否优先打包 **阶段 A + 阶段 B**，还是优先聚焦 **远程/移动端（阶段 B + 阶段 C）**？
- [ ] **Q-002**：FR-003 的图片临时文件清理策略——按会话退出清理，还是定时过期清理（如 24h）？
- [ ] **Q-003**：FR-007 的多端尺寸策略默认行为——移动端接入已活跃桌面终端时，默认「保持原尺寸」还是默认「接管尺寸」？
- [ ] **Q-004**：FR-004（OSC 52）是否默认开启，还是在设置中提供开关（防止不受信任的远端程序改写剪贴板）？
