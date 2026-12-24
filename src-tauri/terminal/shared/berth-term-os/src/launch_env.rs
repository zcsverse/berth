//! Agent 启动时注入的环境变量只属于那一个 Agent 会话。从会话里拉起的 Berth 宿主、termd 或另一个
//! Agent 会原样继承它们（会话目录退出即删、服务商地址与密钥各不相同），所以注入时留一份记录
//! （[`record`]），这些进程启动时、以及 termd 拿发起方的环境给新终端打底时据此还原。

use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::path::{Component, Path};

use serde_json::{json, Value};

/// 记录：`{变量名: [注入的值, 原值或 null]}`。
pub const LAUNCH_ENV: &str = "BERTH_LAUNCH_ENV";

/// 只描述某一个终端 pane / 某一次启动的变量；常驻进程不属于任何 pane。
const PANE_VARS: [&str; 8] = [
    "BERTH_PANE",
    "BERTH_TARGET_REF",
    "BERTH_AGENT_TTY",
    "BERTH_TODO_ID",
    "BERTH_LAUNCH_INPUTS",
    "BERTH_LAUNCH_MANIFEST",
    "BERTH_LAUNCH_RECORD",
    "BERTH_MEMBER_STATE",
];

/// 即将注入 `env` 时的记录值，放进 [`LAUNCH_ENV`] 一起交给 Agent。
pub fn record<'a>(env: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let record: serde_json::Map<_, _> = env
        .into_iter()
        .filter(|(name, _)| *name != LAUNCH_ENV)
        .map(|(name, value)| (name.to_owned(), json!([value, std::env::var(name).ok()])))
        .collect();
    Value::Object(record).to_string()
}

/// `vars` 去掉 Agent 会话注入的变量与 pane 身份后剩下的：给新终端打底用。
pub fn without_session(vars: impl IntoIterator<Item = (OsString, OsString)>) -> Vec<(OsString, OsString)> {
    let mut vars: BTreeMap<_, _> = vars.into_iter().collect();
    for (name, value) in undo(&vars) {
        match value {
            Some(value) => vars.insert(name, value),
            None => vars.remove(&name),
        };
    }
    for name in PANE_VARS {
        vars.remove(OsStr::new(name));
    }
    vars.into_iter().collect()
}

/// 还原当前进程从 Agent 会话继承来的变量。须在起线程之前调用。
pub fn leave_agent_session() {
    for (name, value) in undo(&std::env::vars_os().collect()) {
        match value {
            Some(value) => std::env::set_var(name, value),
            None => std::env::remove_var(name),
        }
    }
}

/// 常驻进程（宿主、termd）启动时用：另外去掉 pane 身份。
pub fn leave_pane() {
    leave_agent_session();
    for name in PANE_VARS {
        std::env::remove_var(name);
    }
}

/// 需要改的变量；`None` 表示删除。
fn undo(vars: &BTreeMap<OsString, OsString>) -> BTreeMap<OsString, Option<OsString>> {
    let mut changes = BTreeMap::new();
    if let Some(text) = vars.get(OsStr::new(LAUNCH_ENV)) {
        changes.insert(LAUNCH_ENV.into(), None);
        let record: serde_json::Map<String, Value> = text
            .to_str()
            .and_then(|text| serde_json::from_str(text).ok())
            .unwrap_or_default();
        for (name, entry) in record {
            // 会话里又被显式改过的值以改过的为准。
            let current = vars.get(OsStr::new(&name)).and_then(|value| value.to_str());
            if current.is_some() && current == entry[0].as_str() {
                changes.insert(name.into(), entry[1].as_str().map(Into::into));
            }
        }
    }
    // 指向会话目录的值离开会话就是死路径：旧版本注入时没有记录，还原出的原值也可能是更早一次的残留。
    for (name, value) in vars {
        let current = match changes.get(name) {
            Some(Some(previous)) => previous,
            Some(None) => continue,
            None => value,
        };
        let kept: Vec<_> = std::env::split_paths(current)
            .filter(|path| !in_session_dir(path))
            .collect();
        if kept.len() == std::env::split_paths(current).count() {
            continue;
        }
        let kept = std::env::join_paths(kept).ok().filter(|value| !value.is_empty());
        changes.insert(name.clone(), kept);
    }
    changes
}

/// 路径位于启动器建的会话目录里：`berth-<插件 id>-<pid>-<纳秒>`，或 `.berth-<插件 id>-session-*`。
fn in_session_dir(path: &Path) -> bool {
    path.is_absolute()
        && path.components().any(|part| match part {
            Component::Normal(name) => name.to_str().is_some_and(|name| {
                session_dir_pid(name).is_some()
                    || name
                        .strip_prefix(".berth-")
                        .is_some_and(|rest| rest.contains("-session-"))
            }),
            _ => false,
        })
}

/// 启动临时目录名 `berth-<插件 id>-<pid>-<纳秒>` 里的 pid；不是这种目录返回 `None`。
pub fn session_dir_pid(name: &str) -> Option<i32> {
    let mut parts = name.strip_prefix("berth-")?.rsplitn(3, '-');
    let nanos = parts.next()?;
    let pid = parts.next()?;
    let id = parts.next()?;
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    // 插件 id 的字符集（`berth_tool_core::paths::is_valid_manifest_id`）。
    let id_ok = id.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b));
    (id_ok && digits(nanos) && digits(pid))
        .then(|| pid.parse().ok().filter(|pid| *pid > 0))?
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn run(vars: &[(&str, &str)]) -> BTreeMap<String, String> {
        without_session(vars.iter().map(|(k, v)| (k.into(), v.into())))
            .into_iter()
            .map(|(k, v)| (k.into_string().unwrap(), v.into_string().unwrap()))
            .collect()
    }

    #[test]
    fn recorded_values_are_restored_unless_changed_since() {
        let env = run(&[
            (
                LAUNCH_ENV,
                r#"{"KEY":["session","mine"],"URL":["http://proxy",null],"DIR":["/a","/b"]}"#,
            ),
            ("KEY", "session"),
            ("URL", "http://proxy"),
            ("DIR", "/explicit"),
            ("OTHER", "x"),
            ("BERTH_PANE", "%9"),
            // 漏给新终端，它一轮结束就会误结算那条待办。
            ("BERTH_TODO_ID", "todo-1"),
        ]);
        let expected = [("DIR", "/explicit"), ("KEY", "mine"), ("OTHER", "x")];
        assert_eq!(env, expected.map(|(k, v)| (k.into(), v.into())).into());
    }

    #[test]
    fn session_dirs_left_by_older_versions_are_dropped() {
        let env = run(&[
            ("PI_CODING_AGENT_DIR", "/var/folders/x/T/berth-pi-123-456/agent"),
            ("CODEX_HOME", "/home/u/.berth-codex-session-abc"),
            ("PATH", "/usr/bin:/tmp/berth-pi-123-456/agent/bin:/bin"),
            ("BERTH_TMPDIR", "/run/user/1000/berth-dev"),
            ("NOTE", "see berth-pi-123-456"),
            ("ODD", "a::b"),
        ]);
        let expected = [
            ("BERTH_TMPDIR", "/run/user/1000/berth-dev"),
            ("NOTE", "see berth-pi-123-456"),
            ("ODD", "a::b"),
            ("PATH", "/usr/bin:/bin"),
        ];
        assert_eq!(env, expected.map(|(k, v)| (k.into(), v.into())).into());
    }

    #[test]
    fn a_restored_value_may_itself_be_stale() {
        let env = run(&[
            (LAUNCH_ENV, r#"{"DIR":["/tmp/berth-pi-2-2/agent","/tmp/berth-pi-1-1/agent"]}"#),
            ("DIR", "/tmp/berth-pi-2-2/agent"),
        ]);
        assert!(env.is_empty(), "{env:?}");
    }
}
