# Berth 内置浏览器改造任务清单

> 对应规格：`docs/ideas/browser-upgrade-prd.md`

## 阶段 1：基础设施与视频/弹窗兼容（P0）
- [x] **TASK-1.1**：接入支持 `proprietary_codecs` 的 CEF 构建配置与开发说明（`CEF_PATH`，详见 `docs/browser-cef-codecs.md`；待 CI/本地配置自定义二进制包后实测 H.264）
- [x] **TASK-1.2**：修复 OAuth 弹窗策略与防 App Origin 导航保护（`src-tauri/src/commands/browser.rs`）
- [x] **TASK-1.3**：原生导航栈（`go_back` / `go_forward` / `stop`）与 `browser://nav-state` 状态同步 + 工具栏加载态

### Checkpoint 1
- [ ] 原生导航、停止加载、OAuth 弹窗与视频解码配置验证通过

## 阶段 2：对标 Orca 的核心交互补全（P0）
- [x] **TASK-2.1**：实现 DevTools 一键开关（`devtools` action + `FileTabButton`）
- [x] **TASK-2.2**：实现页内查找（`find` / `stop_find` + 紧凑查找条；`tauri-runtime-cef` 暂未暴露 `FindHandler` 计数回调，已实现真实高亮与上下导航）
- [x] **TASK-2.3**：实现页面缩放（`zoom` action + 快捷键 + 按需显示重置按钮）
- [x] **TASK-2.4**：升级 `native-occlusion` 为视口矩形相交精准让位 + 单元测试

### Checkpoint 2
- [ ] DevTools、页内查找、缩放与精准让位全部通过验证

## 阶段 3：高频顺手体验增强（P1）
- [x] **TASK-3.1**：补齐右键上下文菜单与文件下载事件流（已并入 `tasks/pointer-unification-todo.md` 的 `TASK-P3.2` / `TASK-P3.3` 完成）
- [x] **TASK-3.2**：地址栏本地历史补全与快捷键（前端主壳/工具栏快捷键已覆盖；子 WebView 焦点穿透待后续按需在 `tauri-runtime-cef` 侧补齐）

### Checkpoint 3（最终验收）
- [ ] 所有 P0 / P1 验收标准通过，双语完整，远程端无回归
