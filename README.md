<div align="center">

# Berth

**Run the AI coding agent CLIs you already use inside real terminals. Berth brings your projects, sessions, multi-agent collaboration, built-in editors, browser, and remote devices into one local-first desktop workspace.**

**English** | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/zcsverse/berth?include_prereleases)](https://github.com/zcsverse/berth/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Platforms](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows%20%7C%20Headless-lightgrey)](https://github.com/zcsverse/berth/releases)

[Download](https://github.com/zcsverse/berth/releases) · [Quick Start](#quick-start) · [Features](#feature-overview) · [CLI & MCP](#berth-cli--mcp-server) · [Plugins](#plugins) · [Add Any Agent](#add-any-agent)

![Berth project home: tasks, recent changes, knowledge graph, and Claude Code running side by side](docs/screenshots/home.png)

</div>

---

AI coding agents like **Claude Code**, **Codex CLI**, **Pi**, **Grok**, and **Cline** are getting stronger every week—but using several of them daily quickly gets messy: dozens of terminal tabs with no idea which agent is in which repo, lost sessions from last week, copy-pasting between agents to review each other's work, and jumping across separate apps just to inspect a PDF, DOCX, diff, or local web preview.

**Berth is not another AI agent, and it never wraps your CLI into a crippled chat UI.** It runs native agent CLIs untouched in real PTY terminals while managing everything around them: project context, launch profiles, session history, multi-agent coordination, built-in review & editing tools, and cross-device access.

## Why Berth

- **🖥️ Native Agent CLIs, Zero Adaptation Lag**
  Every agent runs inside a real PTY terminal exactly as its authors built it. When Claude Code or Codex ships a new feature today, it works in Berth today—no client updates required.

- **🤝 Multi-Agent Project Group**
  Agents launched with an **Expert** persona join the project group automatically. Mention one or more agents to delegate tasks; messages are delivered when an agent is idle, replies post back to the thread, and every turn shows exact changed files and line diffs. Hand off work from Claude to Codex in one click. A built-in **Berth** assistant in the group also answers directly using your configured model provider to install plugins, set up experts, or organize tasks and notes.

- **🔌 Native MCP Server & Agent-Controlled Workspace**
  Berth ships a standard stdio MCP server (`berth mcp serve`) plus the `berth` CLI. Agents running in your terminals can open files at exact line numbers in your viewer, read another terminal's output, message another agent in the group, search your knowledge base, save/restore lightweight **Git Checkpoints** (`refs/berth/checkpoints`), hand off structured context across agents, or control the built-in browser—no more playing human copy-paste relay.

- **🌐 Built-In CEF Browser & Remote Localhost Proxy**
  Open HTTP(S) links and local dev servers directly in a native Chromium (CEF) tab inside the workspace. When connecting remotely from a phone or another machine, Berth proxies host `localhost` services and streams interactive CDP screenshots/input so you can inspect and test local web apps from anywhere.

- **📝 Built-In Review, Office Editors, Notes & Tasks**
  Inspect and edit everything beside your agents without switching windows: code, Markdown, sandboxed HTML, PDF (select, highlight, annotate), **OOXML Office documents (`.docx`, `.pptx`, `.xlsx`)**, interactive notebooks, Excalidraw boards (plugin), Git diffs/commits/branches/stashes, and lightweight Git Checkpoints. Double-linked Markdown knowledge bases and tasks live right inside each repo's `.berth/` folder—plain files that travel with Git.

- **💪 Persistent Terminals, Mobile Remote-Lite & Headless Server**
  Terminals are owned by an independent daemon, so closing the Berth window never kills running agents. Reopen and pick up right where you left off. Access the same workspace from your phone's browser with **Remote-Lite** mobile mode, or run **`berth-host`** as a single-binary headless server on a Linux box without a display.

- **🛰️ Multi-Device Workspace & VPS Probe Monitoring**
  Connect other machines running Berth over SSH to browse their projects, terminals, sessions, tasks, and knowledge bases directly in your sidebar—no mounts, no central relay server. Monitor host/VPS health, TCP latency charts, and system resources from a unified **Devices** dashboard (including zero-horizontal-scroll mobile layout).

- **📊 Unified Model Providers, OTLP Token Usage & Quota Alerts**
  Configure model providers once and reuse them across all agents with keys stored in your OS keyring. Track per-provider token & tool usage via OTLP/proxy telemetry, manage subscription expiry & reset cards, and receive quota alerts before hitting limits.

- **🧩 Plugin-Driven Architecture, Zero Vendor Lock-In**
  Berth has zero brand-specific branches in Rust or React. Every agent is a self-contained plugin (`tool.json` + `launch.js`) powered by an embedded JS runtime—no external Node or Python required.

- **🪶 Native Rust Backend + Unified Chromium Rendering**
  Built with Tauri 3 + Rust and unified embedded Chromium (CEF) across Linux, macOS, and Windows for consistent rendering without OS WebView quirks.

## Feature Overview

<table>
<tr>
<td width="50%"><img src="docs/screenshots/sessions.png" alt="Sessions: unified history across Claude Code, Pi, Grok, and Cline grouped by project"><br><sub><b>Sessions</b>: local history from every agent grouped by project, ready to resume</sub></td>
<td width="50%"><img src="docs/screenshots/group.png" alt="Project Group: multi-agent collaboration with expert personas"><br><sub><b>Project Group</b>: agents with expert personas join automatically for structured delegation</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/screenshots/tasks.png" alt="Tasks: in-progress and planned tasks stored inside .berth/"><br><sub><b>Tasks</b>: step-by-step tasks stored in <code>.berth/</code> right inside your repository</sub></td>
</tr>
</table>

| Area | Highlights |
|---|---|
| **Project Home** | Project pulse, "Needs Your Attention" queue, active tasks, commit-grouped recent changes with inline diffs, knowledge graph |
| **Launch & Providers** | One-click launch with Agent + Model Provider + Expert package; OS keyring storage; OTLP token usage, subscription tracking, reset cards & quota alerts |
| **Sessions** | Unified local session discovery & resume across agents; live account quota & reset countdowns for supported CLIs |
| **Terminals** | Persistent daemon, split panes, tab groups, right-click "Copy Terminal ID" for precise agent targeting |
| **Project Group** | `@mention` routing, idle delivery, automatic reply posting, one-click handoff between agents, per-turn file diff summary, mobile-friendly chat |
| **Review & Edit** | Code, Markdown, sandboxed HTML, PDF (highlight/annotate), images, **built-in `.docx`/`.pptx`/`.xlsx` editors**, built-in notebooks & todos, Excalidraw (plugin), **built-in CEF browser**, Git changes/commits/branches/stashes/checkpoints, OS file associations |
| **Knowledge & Tasks** | Bi-directional Markdown knowledge base (search, backlinks, maintenance hints); tasks with steps, branch/worktree binding, and scheduled routines |
| **Multi-Device & VPS** | SSH-connected remote Berth hosts (projects, terminals, sessions, tasks, knowledge), offline-readable cache, resumable drag-and-drop upload, VPS probe latency & health charts |
| **Remote & Headless** | Password-protected HTTPS browser access, PWA full-screen mode, **Remote-Lite** mobile UI, native mobile terminal text selection, `berth-host` headless server mode |
| **Extensibility** | Built-in `berth mcp serve` stdio MCP server, plugin marketplace (`berth-plugins`), GitHub Stars/Trending browser (`gh`), smart search, selection translation, EN/ZH UI, dark/light themes |

## Quick Start

1. **Install Berth**: Download the installer for your platform from [GitHub Releases](https://github.com/zcsverse/berth/releases).
2. **Install Agent Plugins** (Berth ships clean—install only the agents you use): pick them in **Settings → Plugins → Plugin Store**, or run in your terminal (pulls from [berth-plugins](https://github.com/zcsverse/berth-plugins), requires `git`):
   ```bash
   berth tools install claude
   berth tools install codex
   ```
   You can also copy any directory from [`plugins/`](plugins/) into `~/.berth/tools/` and refresh in **Settings → Plugins**.
3. **Open a Project**: Pick a local folder or clone directly from GitHub Stars / Trending.
4. **Launch an Agent**: Click `+` on the right side of the auxiliary panel tab bar and choose an agent to start it in your project directory.
5. **Collaborate in Project Group**: Launch agents with an Expert persona and mention them in the project group to coordinate work.

> **Prerequisite**: Install and log into your preferred agent CLIs (e.g. `claude`, `codex`, `pi`) as usual. Berth itself does not require Node.js or Python—plugin scripts run inside its embedded JS engine.

## `berth` CLI & MCP Server

Both you and your agents can drive the workspace from any terminal opened in Berth, or connect over standard **MCP (Model Context Protocol)**:

```bash
berth open docs/report.html:12                            # Open a file in Berth and jump to line 12
berth project current-file                                # Read the file you are currently viewing
berth terminal ls                                         # List active terminals
berth terminal capture -t myproj:3                        # Capture output from another terminal
berth project . group post main --to <member> --text "…"  # Post a message to an agent in the group
berth project . task create "Title"                       # Create a project task
berth project . knowledge search <query>                  # Search the project knowledge base
berth mcp serve                                           # Start the built-in stdio MCP server
berth guide                                               # Print the full agent usage guide
```

Run `berth --help` to see all available commands.

## Who It's For

- Developers using **two or more AI agent CLIs** who want one coherent workspace instead of scattered terminal windows
- Teams or solo builders who want **multiple agents collaborating and reviewing each other** inside the same repository
- Anyone juggling multiple projects who wants **per-project session history, notes, tasks, and Git Checkpoints** that stay with the repo
- Developers who want to **review diffs, PDFs, Office docs, and local web previews right next to their agents**—and check in from mobile or another machine

If you only use a single IDE-embedded chat assistant, or your primary workflow is spinning up dozens of parallel worktrees at once, a dedicated single-purpose tool may fit better. Berth focuses on **long-term, multi-agent collaboration inside a project where all context and outputs stay local and version-controlled**.

## Installation & Platforms

| Platform | Package | Status |
|---|---|---|
| Linux x64 / arm64 | `.deb` / `.rpm` | x64 `.deb` daily-driven by the author; requires Ubuntu 24.04 / Debian 13+ (GTK ≥ 4.14) |
| macOS Apple Silicon / Intel | `.dmg` | Less tested |
| Windows x64 / arm64 | `.exe` (NSIS) | Less tested |
| Linux Server (Headless) | `berth-host` | Single-binary headless host via `pnpm build:headless` |

Installers are not yet notarized / code-signed with Apple or Microsoft certificates, so the first launch requires one-time OS approval:

- **macOS**: If blocked as an unidentified developer, open **System Settings → Privacy & Security → Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/berth.app`.
- **Windows**: Click **More info → Run anyway** on the SmartScreen prompt.

## Remote & Mobile Access

Enable remote access under **Settings → General → Remote Access** by setting a password, providing a browser-trusted HTTPS certificate and private key, and selecting the local interface address to listen on (LAN, direct Ethernet, or private mesh network). Berth will list the reachable URLs; open one in a mobile or desktop browser, enter the password, and optionally add it to your home screen for full-screen PWA use. Mobile browsers automatically enable **Remote-Lite** mode for low-latency, low-bandwidth responsiveness (switchable to full mode anytime).

If you use Tailscale, generate a trusted certificate on your host with:

```bash
tailscale cert <machine>.<tailnet>.ts.net
```

Then configure the resulting `.crt` and `.key` paths in Berth. Open the URL using the certificate's hostname (opening by raw IP will fail TLS verification).

> ⚠️ Remote access is protected by a single password. Only listen on trusted networks (LAN, direct cable, or private VPN/Tailnet)—never expose it directly to the public internet.

## Multi-Device & VPS Monitoring

Add any SSH-accessible machine running Berth in the **Devices** panel to see its projects in your sidebar. Terminals, agents, files, sessions, tasks, and knowledge bases execute on the remote host while your local Berth acts as the native UI—remote providers and credentials never leave the remote machine. Even machines without Berth installed can be monitored via built-in VPS probes (latency & health charts) and accessed via one-click SSH terminals. Pair with the [Tailscale plugin](https://github.com/zcsverse/berth-plugins/tree/main/tailscale) to link devices across networks.

## Plugins

Berth does not bundle plugins by default. Install what you need from **[zcsverse/berth-plugins](https://github.com/zcsverse/berth-plugins)** via **Settings → Plugins → Plugin Store** or `berth tools install <id>`:

| Plugin | Purpose |
|---|---|
| `claude` · `codex` · `pi` · `grok` · `cline` · `agy` · `hermes` | Native Agent CLI integrations: launch options, local session discovery, account quota |
| `gh` | Git & GitHub CLI: account switching, GitHub Stars/Trending discovery, PR & CI workflows |
| `officecli` | Extended Office document actions and agent handoff for `.docx` / `.xlsx` / `.pptx` |
| `excalidraw` | Edit `.excalidraw` and Obsidian `.excalidraw.md` diagrams in-tab; render `![[board]]` in Markdown |
| `smart-search` | Web search with Chromium fallback for agents and workspace queries |
| `tailscale` | Private mesh networking: inspect online peers, interact with remote Berth hosts, transfer files |
| `latex` · `exam` · `sounding` | Specialized authoring, study, and workflow extensions |

## Add Any Agent

Every agent is a folder under `~/.berth/tools/<id>/`:

```text
~/.berth/tools/<id>/
├── tool.json         # Identity, capabilities, resource paths
├── launchbar.json    # Static launch bar controls
├── launch.js         # Launch logic (runs in embedded JS engine, takes effect on next launch)
└── sessions.json     # Optional: where to read local session history
```

See [`docs/agent-contracts.md`](docs/agent-contracts.md) and [`docs/plugin-development.md`](docs/plugin-development.md) for the full contract and plugin development guide.

## Data & Privacy

- `~/.berth/` — plugins, expert packages, prompts, and skills (human-editable)
- `~/.local/share/app.berth/` (Linux) — SQLite database, logs, and caches
- `<project>/.berth/` — project knowledge base and tasks (`.berth/local/` holds machine-local state and stays untracked)
- Secrets — stored in your OS keyring

**Berth collects zero telemetry and never uploads your code or sessions.** Outbound requests only happen when you explicitly trigger them: checking for updates in Settings, browsing GitHub Stars/Trending, querying agent account quotas, running selection translation (Google / DeepL / Volcengine), or calling your configured model providers.

## Project Status

Early `0.x` software, used daily by the author to build Berth itself. UI, plugin contracts (`tool.json`), and `berth` CLI flags may still evolve; primary development happens on Linux, while macOS and Windows receive less day-to-day testing. Issues and feedback are welcome.

## Build from Source

Requires **Node.js 22+**, **pnpm**, **Rust 1.96.1**, and platform dependencies for Tauri + CEF (Ubuntu 24.04+: `libgtk-4-dev`, `libdbus-1-dev`).

```bash
pnpm install
pnpm tauri dev          # Development mode
pnpm release:deb        # Linux: build .deb package
pnpm build:headless     # Linux: build single-binary headless server (berth-host)
```

See [`docs/architecture.md`](docs/architecture.md) for the system architecture and [`AGENTS.md`](AGENTS.md) for coding guidelines.

## License & Acknowledgments

Licensed under the **Apache-2.0 License**—see [LICENSE](LICENSE). Portions of the codebase derive from the following projects (see [NOTICE](NOTICE)):

- [Codeg](https://github.com/xintaofei/codeg) (Apache-2.0) — application framework
- [RMUX](https://github.com/helvesec/rmux) (MIT / Apache-2.0) — terminal runtime

Berth is an independent project and is not affiliated with the authors of the projects above.
