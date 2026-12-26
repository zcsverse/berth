---
name: berth
description: 用 Berth 做这些事之前读：待办；操作另一台设备；整理知识库；处理 Word / PPT / Excel；Berth 自己出问题时检查和上报；某个 Agent 或终端表现不对，查它实际做了什么；找以前的会话，把经验整理成 skill。只是看文件、终端、浏览器时直接用 Berth MCP 工具，不用读。
---

# Berth

动手之前只读对应的那一个文件，它们和本文件在同一个目录：

| 要做的事 | 读 |
|---|---|
| 记待办、开新终端、整理空间、读别的会话 | `todos.md` |
| 操作另一台设备 | `devices.md` |
| 查或写知识库；把 PDF、Word、网页、会话存进知识库 | `knowledge.md` |
| 改或新建 .docx / .pptx / .xlsx | `office.md` |
| Berth 不正常，或要把问题报给开发者 | `doctor.md` |
| 某个 Agent 或终端没做对，查它卡在哪一步；详细分析、总结以前的会话；把经验整理成 skill | `sessions.md` |

`berth` 命令直接可用，参数看各命令的 `--help`。命令里的 `.` 是当前目录所在项目，别的项目换成 `berth project ls` 里的名称或 ID。
`berth guide <名字>`（如 `berth guide todos`）打印同一份文件；已装的插件工具见 `berth tools list`，用前 `berth tools show <id>`。
