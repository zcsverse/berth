---
name: berth
description: 用 Berth 做这些事之前读：待办；操作另一台设备；处理 Word / PPT / Excel；Berth 自己出问题时检查和上报；某个 Agent 或终端表现不对，查它实际做了什么；找以前的会话，把经验整理成 skill；按实际运行情况改进专家。只是看文件、终端、浏览器时直接用 Berth MCP 工具，不用读。
---

# Berth

动手之前只读对应的那一个文件，它们和本文件在同一个目录。里面写的是推荐做法，有更合适的办法就用；用户明确的要求优先。
只有三件事不能省：往外发送、删除、覆盖用户的东西要先得到同意；密钥和隐私不外传；标明「不要重复」的操作不重做。

| 要做的事 | 读 |
|---|---|
| 记待办、开新终端、整理空间、读别的会话 | `todos.md` |
| 操作另一台设备 | `devices.md` |
| 改或新建 .docx / .pptx / .xlsx | `office.md` |
| Berth 不正常，或要把问题报给开发者 | `doctor.md` |
| 看或改专家（提示词、能力、记忆），按它跑过的会话改进它 | `experts.md` |
| 某个 Agent 或终端没做对，查它卡在哪一步；详细分析、总结以前的会话；把经验整理成 skill | `sessions.md` |

`berth` 命令直接可用，参数看各命令的 `--help`。命令里的 `.` 是当前目录所在项目，别的项目换成 `berth project ls` 里的名称或 ID。
`berth guide <名字>`（如 `berth guide todos`）打印同一份文件；已装的插件工具见 `berth tools list`，用前 `berth tools show <id>`。

用户要长期改变你用 Berth 的方式时（如「以后提 issue 直接用 gh」），写进 `$BERTH_HOME/guides/`（默认 `~/.berth/guides/`），不改本目录的文件：
`guide.md` 每个会话都带着，只放短的；只和某件事有关的写进同名文件（如 `doctor.md`）；`tools.md` 里 `## <工具名>` 下面的文字替换那个 MCP 工具的说明。
用户也能自己在「设置 → 通用 → Agent 说明」里改。它们优先于这里的做法，新会话生效；入网后共用一份，要在管理设备上改。
