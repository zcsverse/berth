# 全局指针、选区与右键统一任务清单

> 对应规格：`docs/ideas/pointer-selection-unification-prd.md`（合并原 `tasks/todo.md` 的 `TASK-3.1`）

## 阶段 1：终端 vs Agent Fullscreen 冲突修复（P0）
- [x] **TASK-P1.1**：终端鼠标所有权分层与 `Shift` 强制选词/右键（`src/components/terminal/terminal-view.tsx`、`src/pointer/adapters/terminal.ts`、`src/pointer/adapters/terminal.test.ts`）

## 阶段 2：全局 `data-pointer-mode` 与编辑器/终端收敛（P0）
- [x] **TASK-P2.1**：`PointerProvider` 引入 `data-pointer-mode`，关闭 `editor` / `terminal` 左键自动弹浮条，补齐无选区基础右键菜单（`src/pointer/provider.tsx`、`src/pointer/types.ts`、`src/pointer/provider.test.tsx`）

### Checkpoint 1
- [x] 终端全屏 TUI、普通终端、代码编辑器、文档阅读区全部符合契约

## 阶段 3：内置浏览器选区、划词与右键统一（P0 + P1）
- [x] **TASK-P3.1**：CEF 选区主题色同步与非输入区划词浮条桥接至主壳 `PointerProvider`
- [x] **TASK-P3.2**：CEF 原生右键拦截并由主壳 `PointerProvider` 统一渲染（含链接/选区/编辑框/检查元素与 `selectionAction`）
- [x] **TASK-P3.3**：CEF 文件下载回调与安全落盘通知（`browser://download`）

### Checkpoint 2（最终验收）
- [x] 桌面端全 Surface 交互统一、双语完整、远程端无回归
