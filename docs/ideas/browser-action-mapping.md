# `browser_action` 全量映射与瘦身精简清单（Electron `<webview>`）

本文档审计旧 Tauri 3 CEF 实现（`src-tauri/src/commands/browser.rs`，2,952 行）与全部调用方（前端工作区、远程浏览器画布、CLI / Agent MCP、供应商订阅检测），明确 Electron 迁移中 `electron/browser-manager.cjs` 的动作映射、安全边界与可淘汰的 CEF 专属 hack。

## 1. 瘦身总览

| 维度 | 旧实现（`browser.rs` / CEF） | 新实现（`browser-manager.cjs` / Electron） | 变化 |
| --- | --- | --- | --- |
| 代码规模 | 2,952 行 Rust + 250 行注入脚本 | ~560 行 CJS（目标 400～650 行） | **瘦身 ~80%** |
| 视图容器 | Tauri Child WebView + CEF 裸句柄 | 主窗口里的 `<webview>`，挂在不卸载的固定层（`browser-guest-layer.tsx`），CSS 锚点贴到面板 | 普通 DOM 层叠 |
| Z-order / 遮罩 | `raise_browser_overlays` 平台补丁 | CSS `z-index` | 淘汰平台补丁 |
| 截图 / 输入 / 推流 | 手写 CDP JSON-RPC 桥接 + 离屏坐标 `(-20000, 0)` | `capturePage()`、`sendInputEvent()`、`insertText()` | 淘汰 CDP 协议层 |
| Console 收集 | 页面注入 `console.error/warn` monkey-patch | 主进程监听 `webContents.on("console-message")` | 零页面侵入 |
| 右键菜单 | 页面注入 `contextmenu` + `Runtime.addBinding` | 主进程监听 `webContents.on("context-menu")`，弹系统原生菜单（不在主窗口画菜单盖住网页） | 零页面侵入 |
| 选区主题色 | 页面注入 `window.__berthSetSelectionColor` | `webContents.insertCSS()` | 极简原生 API |
| 线程同步 | `with_cef_webview` + oneshot + 2s 超时包装 | Main 进程单线程直接调用 | 零同步样板 |

---

## 2. 全量 24 个 `browser_action` 映射表

调用方图例：**UI**（`browser-workspace-view.tsx` / `browser-actions.ts`）、**Remote**（`remote-browser-canvas.tsx` / 远程 Web）、**CLI/MCP**（`berth-cli` 控制面 `CONTROL_ACTIONS`）、**Provider**（`provider-subscription-section.tsx`）。

| # | Action | 真实调用方 | 阶段 | Electron 实现 | 权限（caller） |
| --- | --- | --- | --- | --- | --- |
| 1 | `open` | UI, CLI/MCP | Phase 1 | 创建或复用隔离网页：发 `browser://guest` 请渲染端建出 `<webview>`，`attach_guest` 接上后校验非自嵌套并 `loadURL`；CLI 无 `tabId` 时生成 `browser:agent-*` 并推送 `browser://open-tab` | 全部 |
| 2 | `close` | UI, CLI/MCP | Phase 1 | 关闭关联 DevTools、停止关联流、发 `browser://guest`（`mounted: false`）移除 `<webview>`；非 `main` 调用时推送 `browser://closed` | 全部 |
| 3 | `bounds` | UI | Phase 1 | 只报显隐与尺寸（尺寸供隐藏后截图沿用），位置由 CSS 决定；`seq` 乱序丢弃 | 仅 `main` |
| 4 | `list` | UI, CLI/MCP, Provider | Phase 1 | 返回所有受管 Tab 元数据 `{ tabs: [{ tabId, url, title, visible, width, height }] }` | 全部 |
| 5 | `navigate` | UI, Remote, CLI/MCP | Phase 1 | 规范化 URL + 防自嵌套校验 + `webContents.loadURL(url)` | 全部 |
| 6 | `back` | UI, Remote, CLI/MCP | Phase 1 | `webContents.navigationHistory.canGoBack()` / `goBack()` + 推送 `browser://nav-state` | 全部 |
| 7 | `forward` | UI, Remote, CLI/MCP | Phase 1 | `webContents.navigationHistory.canGoForward()` / `goForward()` + 推送 `browser://nav-state` | 全部 |
| 8 | `reload` | UI, Remote, CLI/MCP | Phase 1 | `webContents.reload()` | 全部 |
| 9 | `stop` | UI, CLI/MCP | Phase 1 | `webContents.stop()` + 推送 `browser://nav-state` | 全部 |
| 10 | `nav_state` | UI, Remote | Phase 1 | 同步读取 `{ canGoBack, canGoForward, isLoading }` | `main`, `remote` |
| 11 | `devtools` | UI | Phase 2 | `openDevTools({ mode: "detach" })` / `closeDevTools()` / `isDevToolsOpened()`（支持 `toggle/open/close`） | 仅 `main` |
| 12 | `find` | UI | Phase 2 | `webContents.findInPage(query, { forward, matchCase, findNext })` | 仅 `main` |
| 13 | `stop_find` | UI | Phase 2 | `webContents.stopFindInPage("clearSelection")` | 仅 `main` |
| 14 | `zoom` | UI | Phase 2 | `getZoomFactor()` / `setZoomFactor()`，支持 `in / out / reset / get` 及显式 `percent`（50～200） | 仅 `main` |
| 15 | `theme_selection` | UI | Phase 2 | `insertCSS("::selection { background-color: ... }")` + `removeInsertedCSS` 替换旧样式 | 仅 `main` |
| 16 | `screenshot` | UI（遮罩垫底）, Remote | Phase 3 | `webContents.capturePage()` → `toJPEG(quality)`，返回 `{ dataUrl, width, height, url, title }` | `main`, `remote` |
| 17 | `eval` | 桌面内部受控调用 | Phase 3 | `webContents.executeJavaScript(js, true)` + `timeoutMs` 超时保护 | 仅 `main` |
| 18 | `snapshot` | UI（发给 Agent）, CLI/MCP, Provider | Phase 3 | `executeJavaScript(SNAPSHOT_SCRIPT)` 提取正文、链接、表单与 `@eN` 可交互引用；可见子 frame 放进 `frames[]`，引用带前缀 `@fN:eM` | 全部 |
| 19 | `console` | UI（发给 Agent）, CLI/MCP | Phase 3 | 返回主进程 `console-message` 缓冲的最近 100 条 `error`/`warn` 日志 | 全部 |
| 20 | `click` | CLI/MCP | Phase 3 | 解析 `@eN` / `@fN:eM` / CSS selector 并执行点击（CLI/plugin 仅允许对可见 Tab 操作） | 全部 |
| 21 | `fill` | CLI/MCP | Phase 3 | 解析 `@eN` / `@fN:eM` / CSS selector，经原型 value setter 设值（兼容 React 受控组件）并派发 `input`/`change`/`blur`（CLI/plugin 仅允许对可见 Tab 操作） | 全部 |
| 21a | `upload_file` | CLI/MCP | #22 | 主进程读绝对路径的普通文件（总量 ≤ 50MB），在目标 frame 用 `DataTransfer` 填进 `<input type=file>` 并派发 `input`/`change`，不弹系统文件框；仅可见 Tab | 全部 |
| 21b | `handle_dialog` | CLI/MCP | #22 | Agent 操作过的 Tab 挂 CDP 监听 `Page.javascriptDialogOpening`；`open`/`navigate`/`click`/`fill`/`upload_file` 遇弹窗立即带回 `dialog`，答复前拒绝页面脚本类动作，经 `Page.handleJavaScriptDialog` 确认/取消/填 prompt；原生对话框照常弹给用户 | 全部 |
| 22 | `fetch_rendered` | CLI/MCP, Provider | Phase 3 | 创建临时隐藏隔离 `WebContentsView` 加载 URL，就绪后抓取 `snapshot` 并立即销毁 | 全部 |
| 23 | `mouse` | Remote | Phase 3 | `webContents.sendInputEvent()` 支持 `click` 与 `wheel` | `main`, `remote` |
| 24 | `input` | Remote | Phase 3 | `webContents.insertText()` + `sendInputEvent({ type: "keyDown" / "keyUp" })` | `main`, `remote` |
| 25 | `attach_guest` / `list_guests` | UI | — | 渲染端固定层把建好的 `<webview>` 交给主进程（只认经 `will-attach-webview` 放行的）/ 取应有网页的全量 | 仅 `main` |

---

## 3. 事件映射（`sendBrowserEvent`）

| 事件名 | 触发时机 | 负载格式 |
| --- | --- | --- |
| `browser://navigated` | `did-navigate` / `did-navigate-in-page` | `{ tabId, url }` |
| `browser://title-changed` | `page-title-updated` | `{ tabId, title }` |
| `browser://nav-state` | `did-start-loading` / `did-stop-loading` / `did-navigate` / `back` / `forward` / `stop` | `{ tabId, canGoBack, canGoForward, isLoading }` |
| `browser://open-tab` | `setWindowOpenHandler` 拦截弹窗 / CLI `open` 无 `tabId` | `{ url, tabId? }` |
| `browser://guest` | 需要 / 不再需要某个网页，或它要不要在隐藏时出画面 | `{ tabId, mounted, paint?, width?, height? }`；错过的用 `list_guests` 补 |
| `browser://closed` | 非 `main` 调用方执行 `close` | `{ tabId }` |
| `browser://download` | 隔离 `session` 的 `will-download` 及其 `done` | `{ tabId, id, fileName, path, state }` |

---

## 4. 明确淘汰的 CEF 专属 Hack（严禁 1:1 翻译）

1. **手写 CDP 协议桥接与 pending 回调表**（原 `browser.rs` ~500 行）：`allocate_devtools_message_id`、`cdp_observers`、`cdp_bridged`、`cdp_call`、`send_cdp_fire_and_forget`。Electron 原生 API 已覆盖截图、输入、脚本执行与事件监听。
2. **离屏坐标 `(-20000, 0)` 与 `was_hidden` 防停帧状态机 + 空闲回收线程**（原 ~350 行）：`ensure_remote_active`、`sync_remote_viewport`、`remote_idle_reaper`。隐藏的 `<webview>` 平时 `display:none`，截图 / 推流 / Agent 操作期间改为 `opacity:0` 继续出画面。
3. **原生窗口 Z-order 平台补丁**（原 ~200 行）：`raise_browser_overlays`。网页与界面同在一个 DOM，由 CSS 层叠决定。
4. **主线程派发与 oneshot 包装**（原 ~300 行）：`with_cef_webview` + 2s 超时 channel。Electron Main 进程天然单线程事件循环。
5. **250 行常驻注入脚本与 `Runtime.addBinding("__berthBridge")`**（原 ~350 行）：不再向第三方网页注入常驻 console/pointer/contextmenu hook，改为 Electron 主进程事件监听与 `insertCSS`，安全面显著收窄。
6. **CEF 指数缩放换算公式与 DevToolsHost 裸指针**（原 ~100 行）：改用 `getZoomFactor()` / `setZoomFactor()` 与 `openDevTools()` / `closeDevTools()`。

---

## 5. 安全隔离红线

1. **独立持久化分区**：所有内置浏览器视图统一使用 `partition: "persist:berth-browser"`，与主界面 `session.defaultSession` 完全隔离；宿主会话凭证仅按 `mainWindow.webContents.id` 注入，内置浏览器无法继承 `Authorization` 头。
2. **零特权桥接**：`preload: undefined`、`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、`webSecurity: true`，严禁暴露 `window.berthDesktop` 或任何 IPC。
3. **防自嵌套**：仅允许 `http:` / `https:` 协议，拒绝 `berth-app://`、`file://`、`javascript:`、`data:` 以及主界面本地源 / `hostBaseUrl` 源；同时在 `open`、`navigate`、`fetch_rendered`、`will-navigate`、`will-redirect` 与 `setWindowOpenHandler` 六处强制拦截。
4. **调用方最小权限**：`cli` / `plugin` 严禁调用 `eval`、`bounds`、`devtools`；`click` / `fill` 仅作用于用户当前可见 Tab。
