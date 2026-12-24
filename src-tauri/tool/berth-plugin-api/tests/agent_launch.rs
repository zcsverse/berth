//! 用仓库里真实的 launch.js 启动假的 Agent CLI，看交给它的会话配置。
//! 独立一个测试进程：要改 HOME / PATH / BERTH_HOME。
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use berth_plugin_api::agent::{launch, LaunchExtras};
use serde_json::Value;

/// 把参数和各家会话配置都追加到 `$OUT`。
const FAKE_CLI: &str = r#"#!/bin/sh
if [ "$1" = app-server ]; then
  printf '{"id":2,"result":{"data":[{"hooks":[{"key":"berth-hook","currentHash":"sha256:trusted","sourcePath":"%s/hooks.json"}]}]}}\n' "$CODEX_HOME"
  cat > /dev/null
  exit 0
fi
{
  for arg in "$@"; do
    printf '%s\n' "$arg"
    file=${arg#--mcp-config=}
    [ -f "$file" ] && cat "$file"
  done
  for file in "$CODEX_HOME"/*.toml "$GROK_HOME/config.toml" "$CLINE_MCP_SETTINGS_PATH" \
    "$HOME"/.gemini/config/agents/*/agent.md "$TMPDIR"/berth-agy-*/berth/mcp_config.json; do
    [ -f "$file" ] && printf '== %s\n' "${file##*/}" && cat "$file"
  done
} >> "$OUT" 2>/dev/null
exit 0
"#;

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

#[test]
fn every_agent_plugin_mounts_the_berth_mcp_with_or_without_an_expert() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    let out = root.join("out");
    for agent in ["pi", "claude", "codex", "grok", "cline", "agy"] {
        let cli = root.join("bin").join(agent);
        write(&cli, FAKE_CLI);
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    for dir in ["home/.codex", "home/.grok", "home/.cline", "home/.pi/agent", "work", "tmp"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let berth = root.join("berth");
    write(&berth.join("mcp/berth.json"), r#"{"name":"Berth","command":"${BERTH_BIN}","args":["mcp","berth-serve"]}"#);
    write(&berth.join("mcp/expert-memory.json"), r#"{"command":"memory-server"}"#);
    write(&berth.join("experts/dev.json"), r#"{"name":"Dev","prompt":"dev"}"#);
    write(&berth.join("prompts/dev.md"), "EXPERT-PROMPT\n");
    write(&berth.join("memory/dev/MEMORY.md"), "MEMORY-INDEX\n");
    for name in ["CODEX_HOME", "GROK_HOME", "CLINE_DIR", "PI_CODING_AGENT_DIR"] {
        std::env::remove_var(name);
    }
    std::env::set_var("HOME", root.join("home"));
    std::env::set_var("TMPDIR", root.join("tmp"));
    std::env::set_var("BERTH_HOME", &berth);
    std::env::set_var("OUT", &out);
    std::env::set_var("PATH", format!("{}:/usr/bin:/bin", root.join("bin").display()));
    std::env::set_current_dir(root.join("work")).unwrap();

    let plugins = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../plugins");
    for agent in ["pi", "claude", "codex", "grok", "cline", "agy"] {
        for expert in [None, Some("dev")] {
            let _ = std::fs::remove_file(&out);
            let argv: Vec<String> = expert
                .map(|id: &str| vec!["--berth-expert".to_owned(), id.to_owned()])
                .unwrap_or_default();
            let extras = LaunchExtras { project: Box::new(|| Value::Null), project_view: || Value::Null };
            let code = launch(&plugins.join(agent).join("launch.js"), &argv, extras);
            let seen = std::fs::read_to_string(&out).unwrap_or_default();
            assert_eq!(code, 0, "{agent} {expert:?}\n{seen}");
            assert!(seen.contains("berth-serve"), "{agent} {expert:?}: no berth MCP\n{seen}");
            assert_eq!(seen.contains("memory-server"), expert.is_some(), "{agent} {expert:?}\n{seen}");
            if agent == "codex" {
                // 没有启动清单，Berth 的 MCP 认不出自己在哪个会话里。
                for name in ["env_vars", "BERTH_HOME", "BERTH_LAUNCH_MANIFEST"] {
                    assert!(seen.contains(name), "{name}\n{seen}");
                }
                // Codex 在工具里再跑的 codex 继承 CODEX_HOME：只有 --profile 那份配置里能信任 Berth 的 hook。
                let trusted: Vec<_> =
                    seen.split("== ").filter(|file| file.contains("sha256:trusted")).map(|file| file.lines().next().unwrap()).collect();
                assert_eq!(trusted, ["berth-expert.config.toml"], "{seen}");
            }
        }
    }
    // 用户自己的配置没被写。
    for file in ["home/.codex/config.toml", "home/.claude.json", "home/.pi/agent/mcp.json", "home/.grok/config.toml"] {
        assert!(!root.join(file).exists(), "{file}");
    }
}
