<div align="center">

# Berth

**你已经在用的 AI 编码 Agent CLI，原样跑在真实终端里。Berth 把项目、会话、多 Agent 协作、内置编辑器、浏览器和多设备都收拢到一个本地优先的工作台。**

[English](README.md) | **简体中文**

[![Release](https://img.shields.io/github/v/release/zcsverse/berth?include_prereleases)](https://github.com/zcsverse/berth/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Platforms](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows%20%7C%20Headless-lightgrey)](https://github.com/zcsverse/berth/releases)

[下载](https://github.com/zcsverse/berth/releases) · [快速开始](#快速开始) · [功能一览](#功能一览) · [CLI 与 MCP](#berth-命令与-mcp-server) · [插件](#插件) · [接入新的 Agent](#接入新的-agent)

![Berth 项目首页：任务、最近变更、知识图谱，右侧是正在工作的 Claude Code](docs/screenshots/home.png)

</div>

---

Claude Code、Codex CLI、Pi、Grok、Cline 这些编码 Agent 越来越强，但用多了会遇到同样的麻烦：终端开了一堆，分不清哪个 Agent 在哪个项目里；上周那次好用的会话找不回来；想让两个 Agent 分工，只能自己来回复制粘贴；Agent 生成的报告、PDF、Word/PPT、diff 或本地网页预览，要切到一堆别的窗口才能看。

**Berth 不做又一个 Agent，也不把 Agent 重新包装成聊天界面。** 它让原生 CLI 照常运行在真实终端里，只负责它们周围的事：在哪个项目里启动、带什么配置启动、跑过哪些会话、彼此怎么协作、产出怎么原地审阅编辑，以及多设备怎么无缝接上。

## 为什么用 Berth

- **🖥️ 原生 CLI，零适配延迟**
  Agent 跑在真实的 PTY 终端里，你看到的就是 CLI 本来的样子。Agent 今天发布新功能，在 Berth 里今天就能用，不用等任何客户端适配。

- **🤝 一个项目群，指挥多个 Agent**
  带着「专家」身份启动的 Agent 会自动进入项目群。你在群里点名一个或几个 Agent 发任务，消息在它空闲时送达，回复自动贴回群里，每一轮改了哪些文件、增删多少行一目了然。让 Claude 写、Codex 审，只需要「转给」一下。群里还有一位内置成员 **Berth**：直接用你配置的模型服务商回答，帮你装插件、配专家、整理任务和知识库，不用另开终端。

- **🔁 原生 MCP Server，Agent 反过来操作工作台**
  内置标准 stdio MCP Server（`berth mcp serve`）与 `berth` CLI。在 Berth 终端里跑的 Agent 可以直接在你面前打开写好的报告并跳到指定行、读取另一个终端的输出、给群里的另一个 Agent 发消息、检索项目知识库、创建/恢复轻量 **Git Checkpoint**（`refs/berth/checkpoints`）、做结构化跨 Agent 上下文交接，甚至操控内置浏览器。协作不再靠你当传话筒。

- **🌐 内置 CEF 浏览器 + 远程 `localhost` 代理**
  HTTP(S) 链接与本地开发服务直接在工作台内置 Chromium（CEF）标签页中打开，不用跳出窗口。在手机或另一台设备远程访问时，支持反代主机 `localhost` 并通过主机 CEF 实时交互渲染，出门在外也能调试本地网页。

- **📝 原地审阅与编辑：Office、PDF、笔记、待办全内置**
  在 Agent 旁边直接查看和编辑产出：代码、Markdown、HTML（沙箱）、PDF（选中、高亮、批注）、**内置 `.docx` / `.pptx` / `.xlsx` Office 编辑器**、内置笔记本与待办、Excalidraw 画板（插件），以及完整的 Git 变更、提交、分支、贮藏与 Checkpoint 快照。知识库和任务存在项目自己的 `.berth/` 目录里，是普通文件，随 Git 走，换 Agent、换电脑都不丢。

- **💪 关掉窗口照样在跑，支持手机轻量模式与无头服务器**
  终端由独立守护进程管理，关闭 Berth 窗口不会中断正在工作的 Agent，重新打开即接上。手机浏览器打开同一个工作台自动启用 **Remote-Lite 远程轻量模式**（低流量、零卡顿，随时可切完整版）；还提供单二进制无头宿主 **`berth-host`**，可在无显示器的 Linux 服务器常驻运行。

- **🛰️ 多台设备 + VPS 探针监控，一个工作台管到底**
  经 SSH 添加装了 Berth 的另一台电脑，它的全部项目、终端、会话、任务、知识库直接出现在侧栏，Agent 在对方机器上跑，拖拽文件可断点续传。内置**设备总览与 VPS 探针监控**（延迟 SVG 折线图、健康度分级、手机端零横滚适配），不挂载、不经中心服务器。

- **📊 统一模型服务商、OTLP 用量统计与额度告警**
  模型服务商配置一次，各 Agent 通用，密钥存系统 keyring。内置基于 OTLP 与旁路响应的 Token / 工具用量统计，支持套餐订阅到期、重置卡追踪与额度告警，避免写到一半突然断额。

- **🔌 任何 Agent，一个插件包接入**
  Berth 的代码里没有一行按 Agent 品牌写的分支。每个 Agent 是一个独立插件包（`tool.json` + `launch.js`），由内嵌 JS 引擎执行，不依赖本机 Node 或 Python。

- **🪶 原生 Rust 后端 + 统一 Chromium 渲染**
  Tauri 3 + Rust 原生后端，Linux / macOS / Windows 三平台统一内置 Chromium（CEF）渲染，摆脱系统 WebView 差异。

## 功能一览

<table>
<tr>
<td width="50%"><img src="docs/screenshots/sessions.png" alt="会话：Claude Code、Pi、Grok、Cline 的历史会话按项目归在一起"><br><sub><b>会话</b>：各家 Agent 的历史会话按项目归在一起，随时恢复</sub></td>
<td width="50%"><img src="docs/screenshots/group.png" alt="项目群：成员是带专家身份启动的 Agent"><br><sub><b>项目群</b>：带专家身份启动的 Agent 自动入群，点名派活</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/screenshots/tasks.png" alt="任务：进行中与规划中的任务，存在项目 .berth/ 里"><br><sub><b>任务</b>：任务和步骤存在项目自己的 <code>.berth/</code> 里，随仓库走</sub></td>
</tr>
</table>

| 模块 | 核心能力 |
|---|---|
| **首页** | 项目脉搏、「需要你处理」清单、进行中的任务、按提交分组的最近变更（行内 diff）、知识图谱 |
| **启动与服务商** | 选 Agent、模型服务商、专家包一键启动；密钥存系统 keyring；OTLP Token 用量统计、套餐订阅与重置卡追踪、额度告警 |
| **会话** | 读取各 Agent 本地历史会话，按项目归类、随时恢复；支持部分 Agent 的账户用量与额度重置倒计时 |
| **终端** | 独立守护进程、分栏、标签组；右键「复制终端 ID」交给 Agent 精准定位 |
| **项目群** | 点名发送、空闲送达、回复回贴、一键转给另一个 Agent、每轮改动文件汇总；手机上也能流畅对话 |
| **审阅与编辑** | 代码、Markdown、HTML（沙箱）、PDF（选中、高亮、批注）、图片、**内置 `.docx`/`.pptx`/`.xlsx` 编辑器**、内置笔记本与待办、Excalidraw 画板（插件）、**内置 CEF 浏览器**、Git 改动/提交/分支/贮藏/**Checkpoint 快照**、系统文件关联 |
| **沉淀与任务** | 双链 Markdown 知识库（搜索、反向链接、待维护提示）；任务带步骤、可绑定分支 / worktree、支持定时运行 |
| **多设备与监控** | 经 SSH 接入另一台 Berth（远端项目、终端、会话、任务、知识库），先出缓存再刷新、离线可读、拖拽断点续传；VPS 延迟/健康度 SVG 探针监控 |
| **远程与无头** | 浏览器凭密码 HTTPS 访问、PWA 全屏、**手机 Remote-Lite 轻量模式**、手机原生选中终端文字；`berth-host` 无显示器服务器模式 |
| **扩展能力** | 内置 `berth mcp serve` stdio MCP Server、官方插件市场、GitHub 星标/趋势浏览与一键克隆（`gh`）、智能搜索（`smart-search`）、划词翻译、中英文界面、深浅色主题 |

## 快速开始

1. **安装 Berth**：从 [Releases](https://github.com/zcsverse/berth/releases) 下载对应平台的安装包。
2. **安装 Agent 插件**（Berth 不自带插件，按需装你在用的）：在「设置 → 插件 → 插件仓库」里点选，
   或在终端运行（从 [berth-plugins](https://github.com/zcsverse/berth-plugins) 仓库安装，需要本机有 `git`）：
   ```bash
   berth tools install claude
   berth tools install codex
   ```
   也可以把 [`plugins/`](plugins/) 下的目录直接拷进 `~/.berth/tools/`，再到「设置 → 插件」里刷新。
3. **打开项目**：选一个本地文件夹，或者从 GitHub 星标 / 趋势里一键克隆。
4. **启动 Agent**：点辅助面板 tab 条右端的「+」，选 Agent 启动，它会在项目目录的终端里运行。
5. **让 Agent 协作**：带专家身份启动的 Agent 会出现在项目群里，在群里点名它们派活。

> **前提**：你已经自己安装并登录了要用的 Agent CLI（例如 `claude`、`codex`、`pi`）。Berth 本身不需要另装 Node 或 Python，插件脚本由内嵌的 JS 引擎执行。

## `berth` 命令与 MCP Server

在 Berth 打开的终端里，Agent 和你都可以用 CLI 或标准 **MCP（Model Context Protocol）** 操作工作台：

```bash
berth open docs/report.html:12                            # 在 Berth 里打开文件，跳到第 12 行
berth project current-file                                # 读取你正在看的文件
berth terminal ls                                         # 列出终端
berth terminal capture -t myproj:3                        # 读另一个终端的输出
berth project . group post main --to <成员> --text "…"     # 给群里的某个 Agent 发消息
berth project . task create "标题"                         # 建任务
berth project . knowledge search <关键词>                  # 查项目知识库
berth mcp serve                                           # 启动内置 stdio MCP Server
berth guide                                               # 给 Agent 看的完整说明
```

`berth --help` 列出全部命令。

## 适合谁

- 同时用两个以上 Agent CLI，想在一个地方统一管理的人
- 想让几个 Agent 在同一个项目里分工、互相审阅的人
- 项目多，想按项目找回以前的 Agent 会话、沉淀知识库和 Git Checkpoint 的人
- 想在 Agent 旁边直接审阅编辑 diff、PDF、Office 文档、本地网页预览，并随时用手机/另一台电脑接入的人

如果你只用一个 Agent、习惯在 IDE 插件里对话，或者主要想**同时开很多 worktree 并行开发**，专门的工具可能更合适；Berth 的重点是**在一个项目里长期和多个 Agent 协作，并把产出留在项目里**。

## 安装说明

| 平台 | 安装包 | 测试情况 |
|---|---|---|
| Linux x64 / arm64 | `.deb` / `.rpm` | x64 `.deb` 作者日常使用；最低 Ubuntu 24.04 / Debian 13（GTK ≥ 4.14） |
| macOS Apple Silicon / Intel | `.dmg` | 测试较少 |
| Windows x64 / arm64 | `.exe`（NSIS） | 测试较少 |
| Linux 服务器（无头） | `berth-host` | 通过 `pnpm build:headless` 构建单二进制无头宿主 |

安装包暂时没有经过 Apple / Microsoft 的签名认证，首次打开时需要手动放行一次：

- **macOS**：打开时提示无法验证开发者，到「系统设置 → 隐私与安全性」点「仍要打开」；或者在终端执行 `xattr -dr com.apple.quarantine /Applications/berth.app`
- **Windows**：SmartScreen 拦截时点「更多信息 → 仍要运行」

## 在手机上使用

在「设置 → 通用 → 远程访问」里设一个访问密码，填上 HTTPS 证书与私钥文件，再填写本机要监听的地址（局域网、网线直连或你自己组的私有虚拟网络），页面会列出可访问地址。手机浏览器打开后输入密码就是同一个工作台，添加到主屏幕即可全屏使用，并默认开启 **Remote-Lite 远程轻量模式**以节省流量和提升响应速度（可随时切回完整模式）。没设密码、证书或地址时不监听。

证书需要是浏览器信任的（自签证书手机上打不开）。用 Tailscale 的话，在本机执行：

```bash
tailscale cert <机器名>.<tailnet>.ts.net
```

把生成的 `.crt`、`.key` 路径填进去即可；续期后重跑同一条命令，Berth 下次连接自动生效。请用证书对应的主机名打开（按 IP 打开会提示证书不符）。

> ⚠️ 远程访问只有一个访问密码：只监听你信任的网络（局域网、网线直连、私有虚拟网络），不要监听公网地址。

## 在另一台电脑上使用与设备监控

在「设备」面板里添加一台能 SSH 登录且装了 Berth 的电脑，侧栏就会列出它的全部项目；打开后终端、Agent、文件、会话、任务、知识库都在对方机器上运行，本机只是原生操作界面，对方的模型服务商和密钥不外传。即使对方未安装 Berth，也可通过内置 **VPS 探针**监控延迟与健康状态，并一键开启 SSH 终端。配合 [Tailscale 插件](https://github.com/zcsverse/berth-plugins/tree/main/tailscale)，跨网络设备也能直接互通。

## 插件

Berth 不自带插件，按需从官方插件仓库 **[zcsverse/berth-plugins](https://github.com/zcsverse/berth-plugins)** 安装（「设置 → 插件 → 插件仓库」点选，或 `berth tools install <id>`）：

| 插件 | 作用 |
|---|---|
| `claude` · `codex` · `pi` · `grok` · `cline` · `agy` · `hermes` | 各家 Agent CLI：启动选项、历史会话、账户用量 |
| `gh` | Git 与 GitHub CLI：推送账户、GitHub 发现页（星标 / 趋势），Agent 用它开 PR、看 CI |
| `officecli` | `.docx` / `.xlsx` / `.pptx` 增强操作，选中文档元素直接交给 Agent 修改 |
| `excalidraw` | 在标签页里编辑 `.excalidraw` 和 Obsidian `.excalidraw.md` 画板，Markdown 里的 `![[画板]]` 显示为图片 |
| `smart-search` | 联网检索与 Chromium 兜底搜索 |
| `tailscale` | 设备间私有网络：查看在线设备、操作另一台设备上的 Berth、传文件 |
| `latex` · `exam` · `sounding` | 面向学术写作、学习与特定工作流的扩展插件 |

## 接入新的 Agent

每个 Agent 是 `~/.berth/tools/<id>/` 下的一个插件包：

```text
~/.berth/tools/<id>/
├── tool.json         # 身份、能力、资源位置
├── launchbar.json    # 启动时的选项
├── launch.js         # 怎么启动（内嵌 JS 引擎执行，改了下次启动就生效）
└── sessions.json     # 可选：去哪里读历史会话
```

格式说明见 [`docs/agent-contracts.md`](docs/agent-contracts.md)，开发指南见 [`docs/plugin-development.md`](docs/plugin-development.md)。

## 数据与隐私

- `~/.berth/`：插件、专家包、提示词、skills，可以手动编辑
- `~/.local/share/app.berth/`（Linux）：数据库、日志、缓存
- 项目里的 `.berth/`：知识库、任务；其中 `.berth/local/` 是本机运行状态，不进 Git
- 密钥：系统 keyring

**Berth 没有遥测，不上传你的代码或会话。** 会主动联网的只有：打开「设置 → 高级」时检查新版本；浏览 GitHub 星标 / 趋势仓库；插件查询 Agent 账户用量；划词翻译调用公开翻译服务（Google、DeepL、火山翻译）；以及你配置的模型服务商，由 Agent 自己调用。

## 项目状态

早期版本（0.x），作者每天用它开发 Berth 本身。界面、配置格式（`tool.json` 等）和 `berth` CLI 还可能有不兼容的变更；主要在 Linux 上开发，其他平台测试不足；开发文档目前主要是中文。欢迎提 issue。

## 从源码构建

需要 Node.js 22+、pnpm、Rust 1.96.1，以及 Tauri + CEF 平台依赖（Ubuntu 24.04+：`libgtk-4-dev`、`libdbus-1-dev`）。

```bash
pnpm install
pnpm tauri dev          # 开发模式
pnpm release:deb        # Linux：打 .deb 包
pnpm build:headless     # Linux：构建单二进制无头服务器（berth-host）
```

架构说明见 [`docs/architecture.md`](docs/architecture.md)。仓库根目录的 [`AGENTS.md`](AGENTS.md) 是写给编码 Agent 的开发规则，人类贡献者也建议读一遍。

## 致谢与许可

Berth 在 Apache-2.0 许可下发布，见 [LICENSE](LICENSE)。部分代码来自以下项目，详见 [NOTICE](NOTICE)：

- [Codeg](https://github.com/xintaofei/codeg)（Apache-2.0）：应用框架
- [RMUX](https://github.com/helvesec/rmux)（MIT / Apache-2.0）：终端运行时

Berth 是独立维护的项目，与上述项目的作者没有隶属关系。
