---
name: office-docs
description: 使用 Berth 内置 Office MCP 工具（berth_office_inspect / berth_office_read / berth_office_edit / berth_office_create）精准检视、阅读、修改与创建 .docx / .pptx / .xlsx 文档。处理 Word、PPT、Excel 文件时遵循此流程。
---

# Office 文档协作（OOXML）

Berth 内置无损 OOXML 引擎，不依赖本机 Office 或外部 CLI；修改时仅更新目标 XML 节点，原文档的图片、主题、样式、页眉页脚与批注字节级保留。

## 标准工作流

1. **先检视结构**：始终先调用 `berth_office_inspect` 获取文档大纲、摘要与各元素 `data-path`；大文档关注返回的 `truncated`，必要时调高 `maxItems` / `maxBytes`（上限 2000 / 262144）。
2. **按需精读**：对需要核对原文或现有格式（加粗、斜体、字号、颜色、对齐）的节点，按 `data-path` 调用 `berth_office_read`。
3. **原子批量修改**：把同一轮改动合并为单个 `berth_office_edit` 的 `ops` 数组一次提交。所有操作按序执行，任一操作失败则整批自动回滚，避免留下半成品。
4. **从零创建**：新建文档使用 `berth_office_create`，按格式传入结构化 `spec`。

## 工具与 `data-path` 速查

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `berth_office_inspect` | 检视大纲与 `data-path` | `path`、`maxItems?`、`maxBytes?` |
| `berth_office_read` | 精读文本与 5 项基础格式 | `path`、`targetPath?` |
| `berth_office_edit` | 原子批量编辑（失败全回滚） | `path`、`ops[]` |
| `berth_office_create` | 从结构化 JSON 生成标准 OOXML | `path`、`spec` |

常用 `data-path` 格式（均从 `inspect` 结果或用户拾取上下文中直接取用，不要盲猜）：

- **Word（`.docx`）**：`/body/p[1]`（段落）、`/body/tbl[1]`（表格）、`/body/tbl[1]/tr[2]/tc[1]`（单元格）
- **PPT（`.pptx`）**：`/slide[1]/shape[@id=2]`（幻灯片文本框）
- **Excel（`.xlsx`）**：`/sheet[Sheet1]`（工作表）、`/sheet[Sheet1]/cell[B3]`（单元格）

`berth_office_edit` 支持的 `op`：

- 通用：`set_text`（`path`, `text`, `format?`）、`set_format`（`path`, `format`）
- Word：`insert_paragraph`（`afterPath?`, `text`, `heading?`, `format?`）、`delete_node`（`path`）、`insert_table_row`（`tablePath`, `cells[]`, `afterRow?`）
- PPT：`add_slide`（`title?`, `body?`, `afterSlide?`）、`delete_slide`（`slide`）
- Excel：`set_cell`（`path`, `value`；支持数字、布尔、字符串或 `=公式`）

`format` 支持 5 项基础格式：`{ bold?, italic?, fontSizePt?, color? ("#RRGGBB"), align? ("left"|"center"|"right"|"justify") }`。

## 质量与版面原则

- **尊重既有样式**：修改已有文档时，优先用 `set_text` 原位改字而非删建节点，不传多余 `format` 覆盖原模板字体与配色。
- **索引顺序**：批量包含 `delete_node` / `delete_slide` 时，先改内容或按倒序删除，避免后续 `ops` 的下标偏移。
- **Word 层次清晰**：标题用 `heading` 级别（1–6），表格列数与表头对齐，避免把结构化数据塞进纯文本段落。
- **PPT 简洁留白**：每页聚焦一个核心结论，要点简短（避免大段文字溢出文本框），标题与正文区分层次。
- **Excel 数据类型正确**：数值传 JSON 数字、计算项传 `=` 开头的公式（如 `"=SUM(B2:B10)"`），不要把数字写成纯文本。
- **旧版二进制格式**：`.doc` / `.ppt` / `.xls` 不受直接编辑支持，遇到时先提示转换为 `.docx` / `.pptx` / `.xlsx`。
