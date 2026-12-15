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

fn host_shell_commands() -> BTreeSet<String> {
    let text = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs"))
        .expect("read desktop-host lib.rs");
    let start = text
        .find("impl Shell for DesktopHostShell")
        .expect("DesktopHostShell moved; update this test");
    let body = &text[start..];
    let body = &body[body.find("fn invoke(").expect("Shell::invoke")..];
    let body = &body[..body.find("is not handled by berth-desktop-host").expect("fallback arm")];
    body.lines()
        .filter_map(|line| line.trim().strip_prefix('"'))
        .filter_map(|rest| rest.split_once("\" =>").map(|(name, _)| name.to_owned()))
        .collect()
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
fn literal_command_parser_handles_generics_and_newlines() {
    assert_eq!(literal_command_after("call(\"a_b\")"), Some("a_b"));
    assert_eq!(literal_command_after("call<Map<string, X>>(\n  \"x1\","), Some("x1"));
    assert_eq!(literal_command_after("callRaw(\"device_fetch\""), Some("device_fetch"));
    assert_eq!(literal_command_after("call(command)"), None);
    assert_eq!(literal_command_after("callback(\"x\")"), None);
}
