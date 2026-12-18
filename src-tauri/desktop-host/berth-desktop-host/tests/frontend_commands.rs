//! 前端经 transport 调用的每个命令都必须有处理方：Electron 桌面命令（`electron-transport.ts`
//! 的 `callDesktopCommand`）、远程层终端专线（`berth_core::remote::TERMINAL_LINE_COMMANDS`）、
//! 核心路由表（`berth_core::router`）或 `DesktopHostShell::invoke`。
//! 否则运行时才落到 "is not handled by berth-desktop-host"（8b0ddcfb、5732385e 都是这么漏的）。
//!
//! 只扫 `getTransport().call*` / `transport.call*` 且命令名是字面量的调用点；
//! 裸 `call(...)` 混有插件桥等其他 API，扫进来会误报，故不收。

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).expect("read src dir").flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk(&path, out);
        } else {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if (name.ends_with(".ts") || name.ends_with(".tsx")) && !name.contains(".test.") {
                out.push(path);
            }
        }
    }
}

/// 从 `receiver` 之后解析 `call`/`callRaw` + 可选泛型 + `(` + 字面量命令名。
fn literal_command_after(rest: &str) -> Option<&str> {
    let rest = rest.strip_prefix("call")?;
    let rest = rest.strip_prefix("Raw").unwrap_or(rest);
    let mut rest = rest.trim_start();
    if rest.starts_with('<') {
        let mut depth = 0usize;
        let mut end = None;
        for (i, c) in rest.char_indices() {
            match c {
                '<' => depth += 1,
                '>' => {
                    depth -= 1;
                    if depth == 0 {
                        end = Some(i + 1);
                        break;
                    }
                }
                _ => {}
            }
        }
        rest = &rest[end?..];
    }
    let rest = rest.trim_start().strip_prefix('(')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let name = &rest[..rest.find('"')?];
    let valid = !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    valid.then_some(name)
}

fn frontend_commands() -> BTreeSet<(String, String)> {
    let src = repo_root().join("src");
    let mut files = Vec::new();
    walk(&src, &mut files);
    let mut found = BTreeSet::new();
    for file in files {
        let text = fs::read_to_string(&file).expect("read ts file");
        for receiver in ["getTransport().", "transport."] {
            for (idx, _) in text.match_indices(receiver) {
                if let Some(name) = literal_command_after(&text[idx + receiver.len()..]) {
                    let rel = file.strip_prefix(&src).unwrap().display().to_string();
                    found.insert((name.to_owned(), rel));
                }
            }
        }
    }
    found
}

/// `case "x":` 收集；`body` 为截取后的源码片段。
fn quoted_case_labels(body: &str) -> BTreeSet<String> {
    body.lines()
        .filter_map(|line| line.trim().strip_prefix("case \""))
        .filter_map(|rest| rest.split('"').next())
        .map(str::to_owned)
        .collect()
}

fn electron_desktop_commands() -> BTreeSet<String> {
    let text = fs::read_to_string(repo_root().join("src/lib/transport/electron-transport.ts"))
        .expect("read electron-transport.ts");
    let start = text
        .find("private async callDesktopCommand")
        .expect("callDesktopCommand moved; update this test");
    let end = start + text[start..].find("default:").expect("callDesktopCommand default arm");
    quoted_case_labels(&text[start..end])
}

/// 允许仅存在于 `DesktopHostShell::invoke` 的纯桌面壳原生命令白名单：
/// 除这些强依赖本地窗口/托盘/通知/内置浏览器/桌面更新器的命令外，
/// 任何业务命令都必须登记到 `berth_core::router`，以确保桌面宿主与无头宿主 100% 一致。
const DESKTOP_ONLY_SHELL_COMMANDS: &[&str] = &[
    "app_update_state",
    "browser_action",
    "send_notification",
    "set_tray_locale",
    "update_appearance_mode",
    "update_traffic_light_position",
];

fn host_shell_commands() -> BTreeSet<String> {
    let text = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs"))
        .expect("read desktop-host lib.rs");
    let start = text
        .find("impl Shell for DesktopHostShell")
        .expect("DesktopHostShell moved; update this test");
    let body = &text[start..];
    let body = &body[body.find("fn invoke(").expect("Shell::invoke")..];
    let body = &body[..body.find("is not handled by berth-desktop-host").expect("fallback arm")];
    let mut commands = BTreeSet::new();
    // 复用 berth_core::remote::remote_desktop_noop 时，将其声明的纯桌面壳静默命令一并纳入统计
    if body.contains("remote_desktop_noop(") {
        commands.extend(
            berth_core::remote::REMOTE_DESKTOP_NOOP_COMMANDS
                .iter()
                .map(|s| (*s).to_owned()),
        );
    }
    for raw_line in body.lines() {
        let line = raw_line.trim();
        if line.starts_with("//") {
            continue;
        }
        // 支持单分支 `"cmd" =>` 以及多模式合并 `"cmd_a" | "cmd_b" =>` 或换行的 `| "cmd_b"`
        let candidate = line.trim_start_matches('|').trim_start();
        if let Some(rest) = candidate.strip_prefix('"') {
            if let Some(name) = rest.split('"').next() {
                if !name.is_empty()
                    && name
                        .chars()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
                {
                    commands.insert(name.to_owned());
                }
            }
        }
    }
    commands
}

#[test]
fn every_frontend_transport_command_has_a_handler() {
    let electron = electron_desktop_commands();
    let shell = host_shell_commands();
    let mut router: BTreeSet<&str> = berth_core::router::names().collect();
    router.extend(berth_core::remote::TERMINAL_LINE_COMMANDS);
    assert!(!electron.is_empty() && !shell.is_empty(), "解析失效：处理表为空");

    let calls = frontend_commands();
    assert!(calls.len() > 50, "解析失效：只扫到 {} 个调用点", calls.len());

    let missing: Vec<String> = calls
        .iter()
        .filter(|(name, _)| {
            !electron.contains(name) && !shell.contains(name) && !router.contains(name.as_str())
        })
        .map(|(name, file)| format!("{name}  ({file})"))
        .collect();
    assert!(
        missing.is_empty(),
        "以下前端命令在 Electron / 终端专线 / core router / DesktopHostShell 中都没有处理方：\n{}",
        missing.join("\n")
    );
}

#[test]
fn desktop_host_shell_only_handles_pure_desktop_commands() {
    let shell = host_shell_commands();
    let whitelist: BTreeSet<String> = DESKTOP_ONLY_SHELL_COMMANDS
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let router: BTreeSet<String> = berth_core::router::names().map(str::to_owned).collect();

    assert!(
        !shell.is_empty(),
        "解析失效：未在 DesktopHostShell::invoke 中解析到任何命令"
    );

    // 1. 严禁往 DesktopHostShell::invoke 塞入白名单之外的业务命令（防止桌面与无头漂移）
    let unexpected: Vec<String> = shell.difference(&whitelist).cloned().collect();
    assert!(
        unexpected.is_empty(),
        "以下非纯桌面壳命令不得写在 DesktopHostShell::invoke 中，请统一下沉到 berth_core::router：\n{}",
        unexpected.join("\n")
    );

    // 2. DesktopHostShell::invoke 与 berth_core::router 不得重复注册同一命令
    let duplicated: Vec<String> = shell.intersection(&router).cloned().collect();
    assert!(
        duplicated.is_empty(),
        "以下命令同时存在于 DesktopHostShell::invoke 与 berth_core::router，请删除壳层重复分支：\n{}",
        duplicated.join("\n")
    );

    // 3. REMOTE_DESKTOP_NOOP_COMMANDS 声明与 remote_desktop_noop 实现保持一致，防清单漂移
    for &cmd in berth_core::remote::REMOTE_DESKTOP_NOOP_COMMANDS {
        assert!(
            berth_core::remote::remote_desktop_noop(cmd).is_some(),
            "REMOTE_DESKTOP_NOOP_COMMANDS 中的 `{cmd}` 未被 remote_desktop_noop 处理"
        );
    }

    // 4. 跨设备代理转发命令必须留在核心路由表，保证桌面宿主与无头宿主共享
    for shared in ["device_fetch", "device_fetch_cancel"] {
        assert!(
            router.contains(shared),
            "跨设备代理命令 `{shared}` 必须注册在 berth_core::router 中"
        );
    }
}

#[test]
fn literal_command_parser_handles_generics_and_newlines() {
    assert_eq!(literal_command_after("call(\"a_b\")"), Some("a_b"));
    assert_eq!(literal_command_after("call<Map<string, X>>(\n  \"x1\","), Some("x1"));
    assert_eq!(literal_command_after("callRaw(\"device_fetch\""), Some("device_fetch"));
    assert_eq!(literal_command_after("call(command)"), None);
    assert_eq!(literal_command_after("callback(\"x\")"), None);
}
