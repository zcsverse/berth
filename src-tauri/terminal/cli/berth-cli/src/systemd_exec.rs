//! systemd unit 的 `ExecStart` / `DropInPaths` 查询与解析工具，
//! 供 `self_update`（校验 drop-in 路径冲突）与 `hub`（自动发现 `--data-dir`）共用。

use std::path::PathBuf;

/// `systemctl show -p ExecStart -p DropInPaths <unit>` 的解析结果。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SystemdUnitExec {
    /// 最终生效的 `ExecStart` 可执行文件路径（优先取结构化 `path=`，其次 `argv[0]`）。
    pub exec_path: Option<PathBuf>,
    /// 最终生效的 `ExecStart` 参数列表（首项已剥离 `-@+!:` 前缀）。
    pub argv: Vec<String>,
    /// `DropInPaths=` 中列出的覆盖配置文件路径。
    pub drop_in_paths: Vec<PathBuf>,
}

/// 查询指定 systemd unit 的 `ExecStart` 与 `DropInPaths`。
#[cfg(target_os = "linux")]
pub(crate) fn show_unit_exec(scope_args: &[&str], unit: &str) -> Option<SystemdUnitExec> {
    let output = std::process::Command::new("systemctl")
        .args(scope_args)
        .args(["show", "-p", "ExecStart", "-p", "DropInPaths", unit])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| parse_systemd_show(&String::from_utf8_lossy(&output.stdout)))
}

/// 解析 `systemctl show` 输出；空 `ExecStart=` 会按 systemd 语义清空前置条目。
pub(crate) fn parse_systemd_show(stdout: &str) -> SystemdUnitExec {
    let mut info = SystemdUnitExec::default();
    for line in stdout.lines().map(str::trim) {
        if let Some(value) = line.strip_prefix("ExecStart=") {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                info.exec_path = None;
                info.argv.clear();
            } else if let Some((path, argv)) = parse_exec_start_entry(trimmed) {
                info.exec_path = path;
                info.argv = argv;
            }
        } else if let Some(value) = line.strip_prefix("DropInPaths=") {
            for token in split_shell_words(value.trim()) {
                let path = PathBuf::from(token);
                if !path.as_os_str().is_empty() && !info.drop_in_paths.contains(&path) {
                    info.drop_in_paths.push(path);
                }
            }
        }
    }
    info
}

/// 解析单条 `ExecStart` 值，支持 `{ path=... ; argv[]=... }` 与普通命令行格式。
fn parse_exec_start_entry(value: &str) -> Option<(Option<PathBuf>, Vec<String>)> {
    let strip_prefix = |s: &str| s.trim_start_matches(['-', '@', '+', '!', ':']).to_owned();

    if let Some(inner) = value.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
        let mut path = None;
        let mut argv = Vec::new();
        for seg in inner.split(';').map(str::trim) {
            if let Some(raw) = seg.strip_prefix("path=") {
                let cleaned = raw.trim().trim_matches(['"', '\'']);
                if !cleaned.is_empty() {
                    path = Some(PathBuf::from(cleaned));
                }
            } else if let Some(raw) = seg.strip_prefix("argv[]=") {
                argv = split_shell_words(raw.trim());
                if let Some(first) = argv.first_mut() {
                    *first = strip_prefix(first);
                }
            }
        }
        if path.is_none() {
            path = argv.first().filter(|s| !s.is_empty()).map(PathBuf::from);
        }
        return (path.is_some() || !argv.is_empty()).then_some((path, argv));
    }

    let mut argv = split_shell_words(value);
    if let Some(first) = argv.first_mut() {
        *first = strip_prefix(first);
    }
    let path = argv.first().filter(|s| !s.is_empty()).map(PathBuf::from);
    (path.is_some() || !argv.is_empty()).then_some((path, argv))
}

/// 轻量拆分命令行字符串（支持单/双引号与反斜杠转义）。
fn split_shell_words(input: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut chars = input.chars();
    let (mut in_single, mut in_double, mut has_token) = (false, false, false);

    while let Some(ch) = chars.next() {
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                cur.push(ch);
            }
        } else if in_double {
            match ch {
                '"' => in_double = false,
                '\\' => {
                    if let Some(next) = chars.next() {
                        cur.push(next);
                    }
                }
                _ => cur.push(ch),
            }
        } else {
            match ch {
                '\'' => (in_single, has_token) = (true, true),
                '"' => (in_double, has_token) = (true, true),
                '\\' => {
                    has_token = true;
                    if let Some(next) = chars.next() {
                        cur.push(next);
                    }
                }
                c if c.is_whitespace() => {
                    if has_token {
                        words.push(std::mem::take(&mut cur));
                        has_token = false;
                    }
                }
                _ => {
                    cur.push(ch);
                    has_token = true;
                }
            }
        }
    }
    if has_token {
        words.push(cur);
    }
    words
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_structured_exec_start_and_drop_ins() {
        let sample = "\
ExecStart={ path=/usr/local/bin/berth ; argv[]=/usr/local/bin/berth hub start --data-dir /srv/hub ; ignore_errors=no }
DropInPaths=/etc/systemd/system/berth-hub.service.d/10-bin.conf /etc/systemd/system/berth-hub.service.d/20-env.conf
";
        let info = parse_systemd_show(sample);
        assert_eq!(info.exec_path, Some(PathBuf::from("/usr/local/bin/berth")));
        assert_eq!(
            info.argv,
            vec!["/usr/local/bin/berth", "hub", "start", "--data-dir", "/srv/hub"]
        );
        assert_eq!(
            info.drop_in_paths,
            vec![
                PathBuf::from("/etc/systemd/system/berth-hub.service.d/10-bin.conf"),
                PathBuf::from("/etc/systemd/system/berth-hub.service.d/20-env.conf"),
            ]
        );
    }

    #[test]
    fn parse_plain_command_with_override_reset_and_quotes() {
        let sample = "\
ExecStart=/usr/bin/old-berth serve
ExecStart=
ExecStart=-\"/opt/my berth/berth\" hub start --data-dir=\"/var/lib/my hub\"
DropInPaths=
";
        let info = parse_systemd_show(sample);
        assert_eq!(info.exec_path, Some(PathBuf::from("/opt/my berth/berth")));
        assert_eq!(
            info.argv,
            vec![
                "/opt/my berth/berth",
                "hub",
                "start",
                "--data-dir=/var/lib/my hub"
            ]
        );
        assert!(info.drop_in_paths.is_empty());
    }
}
