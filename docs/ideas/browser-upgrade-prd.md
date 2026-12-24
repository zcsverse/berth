# Berth 内置浏览器体验与兼容性改造 PRD

- **版本**：v1.0
- **状态**：已确认定稿（本期交付 P0 + P1，P2 留待下一期）
- **参考标杆**：`stablyai/orca`（`BrowserManager` / `BrowserPagePane` 交互范式）
- **适用范围**：Berth 桌面端（Tauri 3 + CEF Child WebView），同步兼容远程/移动端协议边界

---

## 1. 产品概述

### 1.1 背景与根因
当前 Berth 内置浏览器基于 Tauri 3 CEF Child WebView（`src-tauri/src/commands/browser.rs` + `src/components/browser/browser-workspace-view.tsx`），存在三类高频痛点：
1. **视频播放报“网络有问题”**：`src-tauri/Cargo.toml` 默认拉取标准开源 `cef = "=154.5.0"`，关闭了 `proprietary_codecs`（无 H.264 / AAC 解码器），导致 B站、YouTube、MP4/HLS 等主流视频站在 MSE 解码失败时抛出误导性的“网络错误”。
2. **第三方登录弹窗与导航不可靠**：`on_new_window` 无差别拒绝并强转新 Tab，破坏依赖 `window.opener` 的 OAuth 授权流；前进/后退依赖 `window.history.back()` JS 注入，无真实历史栈状态和加载态。
3. **日常页面操作不便与遮挡闪烁**：缺少 DevTools、页内查找、缩放、加载进度/停止、右键菜单、下载与历史补全；`src/lib/native-occlusion.ts` 对任意浮层全局隐藏 WebView，导致无关弹窗触发整页闪烁。

### 1.2 业务目标（可衡量）
- 主流 H.264 / AAC 视频站点（B站、YouTube、常见文档内嵌 MP4/HLS）在桌面端内置浏览器内 **100% 可正常起播**，不再因缺解码器报“网络错误”。
- 浏览器核心日常操作（真实导航、停止/刷新、DevTools、页内查找、缩放、下载）覆盖率对齐 `stablyai/orca` 桌面浏览器基础能力。
- 与浏览器视口无交集的浮层/菜单打开时，原生 WebView 闪烁/让位次数降为 **0**。

### 1.3 明确的不做事项（Non-goals）
- 不将 Berth 桌面架构迁移至 Electron，也不将桌面端原生 WebView 降级为低清 Canvas 画面流。
- 不做 Widevine DRM 商业版权加密视频（如 Netflix、Disney+）内置播放。
- 不做浏览器扩展商店、书签云同步、多账号 Profile 切换器、系统 Chrome 加密 Cookie 解密导入。
- P2（Orca 风格元素点选发给 Agent）排入下一期迭代，不阻断本期交付。

---

## 2. 功能需求

### P0 - 必须实现
- **FR-001：CEF 专有编解码器（H.264 / AAC）构建集成** — 通过 `CEF_PATH` 注入开启 `is_official_build=true proprietary_codecs=true ffmpeg_branding=Chrome` 的 CEF `154.5.0` 分发包；保留现有防后台外联配置。
- **FR-002：OAuth / 授权弹窗兼容** — `on_new_window` 区分普通 `_blank` 链接（开新 Tab）与弹窗特征请求（允许真实弹窗保留 `window.opener`），保持 `ensure_not_app_origin` 安全检查。
- **FR-003：CEF 原生导航栈与加载状态同步** — `back` / `forward` 改为 CEF 原生 `go_back()` / `go_forward()`，新增 `stop` action；推送 `browser://nav-state`（`canGoBack`, `canGoForward`, `isLoading`）；工具栏禁用态、细进度条、刷新/停止切换。
- **FR-004：DevTools 一键开关** — 新增 `devtools` action（`toggle` / `open` / `close`），Tab 栏右侧放 `FileTabButton` 图标开关；关闭 Tab 自动清理 DevTools。
- **FR-005：页内查找（Find-in-Page）** — 新增 `find` / `stop_find` action 与 `browser://find-result` 事件，`Ctrl/Cmd+F` 展开紧凑查找条（计数、Enter/Shift+Enter、Esc 清除高亮）。
- **FR-006：页面缩放（Zoom）** — 新增 `zoom` action（50%–200%），绑定 `Ctrl/Cmd + +/-/0`，仅非 100% 时在工具栏显示当前缩放比按钮（点击重置）。
- **FR-007：原生遮挡矩形相交精准让位** — 升级 `src/lib/native-occlusion.ts` 按目标视口矩形判断相交，无重叠浮层不隐藏 WebView。

### P1 - 应该实现
- **FR-008：右键菜单与文件下载** — 网页右键弹系统原生菜单（见 `browser-action-mapping.md` 第 1 节），接入下载事件落盘系统下载目录（文件名路径清洗）并展示轻量入口。
- **FR-009：地址栏本地历史补全** — 持久化最近 200 条历史，聚焦输入模糊匹配并支持键盘上下选择直达。
- **FR-010：快捷键与焦点协同** — 网页聚焦时 `Ctrl/Cmd+L/R/F/+/-/0`、`F12` 稳定触发。

### P2 - 后续迭代
- **FR-011：元素点选发给 Agent（Orca Design/Grab 模式）**。

---

## 3. 接口契约与 Berth 红线
- 所有后端命令扩展 `browser_action`（`stop`, `devtools`, `zoom`, `find`, `stop_find`），不新增临时 command。
- 后端事件：`browser://nav-state`、`browser://find-result`、`browser://download`。
- 宽控件放 `FileViewerToolbar`，图标开关放 `FileTabButton`，空/默认状态不占位；无引导提示文案，结果可见操作不弹成功 toast；双语更新 `src/i18n/messages/{en,zh-CN}.json`。

---

## 4. 已确认决策
- **Q-001**：开发验证期通过 `CEF_PATH` 接入带 `proprietary_codecs` 的 CEF `154.5.0` 预编译包跑通，正式发版切至 CI 自建缓存与 SHA256 校验。
- **Q-002**：本期交付 **P0 + P1**，**P2** 排入下一期迭代。
