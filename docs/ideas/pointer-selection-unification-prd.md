# Berth 桌面版全局指针、选区与右键交互统一 PRD

- **版本**：v1.0
- **状态**：已确认定稿
- **衔接说明**：承接并合并 `docs/ideas/browser-upgrade-prd.md` 中的 `TASK-3.1`（浏览器右键菜单与下载），避免维护两套菜单体系。

---

## 1. 背景与目标
1. **终端 vs Agent Fullscreen 冲突**：全屏 TUI 开启 `mouseTrackingMode` 时，左键/右键直通 TUI，`Shift + 拖拽/右键` 强制归 Berth 宿主选词与呼出统一菜单。
2. **编辑器/终端不挡视线**：引入 `data-pointer-mode`，仅 `reading` 与 `browser`（非输入区）保留左键划词自动弹浮条；`editor`、`terminal` 关闭左键自动弹浮条，统一通过右键呼出菜单，且无选区右键不漏出原生菜单。
3. **浏览器与 Berth 视觉/交互完全统一**：CEF 同步 Berth 主题 `--selection` 默认色，非输入区划词桥接主壳 `PointerProvider` 弹出同款浮条，原生右键拦截后由主壳统一渲染（浏览器动作 + 复制/发给 Agent/`selectionAction` 插件动作）。

## 2. 全局 Surface 交互契约

| `data-pointer-mode` | 适用区域 | 左键点击/拖选 | 左键自动弹浮条 | 右键菜单（统一 `PointerProvider`） |
| :--- | :--- | :--- | :--- | :--- |
| `reading` | 文档预览、PDF、对话气泡 | 宿主自由选词 | 开启 | 复制 / 发给 Agent / `selectionAction` |
| `browser` | CEF 浏览器非输入区 | 网页正常交互 | 开启（~100ms 桥接） | 新标签打开/复制链接/后退/刷新/检查元素 + 通用动作 |
| `editor` | 代码编辑器、输入框 | 编辑器原生选词 | 关闭 | 剪切/复制/粘贴/全选 + 通用动作 |
| `terminal`（普通屏） | `mouseTrackingMode === "none"` | xterm 自由选词 | 关闭 | 复制/粘贴/清屏/发给 Agent/`selectionAction` |
| `terminal`（全屏鼠标追踪） | `mouseTrackingMode !== "none"` | 默认直通 TUI；`Shift`+拖拽强制选词 | 关闭 | 默认直通 TUI；`Shift`+右键强制呼出统一菜单 |

## 3. 实施任务清单（按优先级）

- **阶段 1（P0）**：`TASK-P1.1` 终端鼠标所有权分层与 `Shift` 强制选词/右键
- **阶段 2（P0）**：`TASK-P2.1` `PointerProvider` 引入 `data-pointer-mode` 收敛自动弹浮条与无选区右键
- **阶段 3（P0/P1）**：`TASK-P3.1` CEF 选区主题色同步与划词浮条桥接、`TASK-P3.2` CEF 右键统一至 `PointerProvider`、`TASK-P3.3` CEF 文件下载回调与安全落盘
