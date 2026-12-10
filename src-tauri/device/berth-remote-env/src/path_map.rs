//! 跨平台双向路径、命令行参数、流式输出与环境变量翻译器。
//!
//! 全部为核心纯函数，无外部 I/O 依赖，支持 Linux / macOS / Windows 任意 3 × 3 组合的
//! 路径前缀替换、Windows 盘符大小写不敏感匹配与正反斜杠规范化。

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// 流式输出行重写器的单行最大缓冲上限（8 KiB）。
/// 超过该长度仍未遇到换行符时立即 flush，避免进度条或长输出被阻塞。
pub const DEFAULT_MAX_LINE_BYTES: usize = 8 * 1024;

/// 操作系统类别。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OsKind {
    /// Linux。
    Linux,
    /// macOS。
    Macos,
    /// Windows。
    Windows,
}

impl OsKind {
    /// 返回当前编译目标对应的操作系统类别。
    pub const fn current() -> Self {
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(target_os = "macos")]
        {
            Self::Macos
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            Self::Linux
        }
    }

    /// 该操作系统使用的主路径分隔符。
    pub const fn separator(self) -> char {
        match self {
            Self::Windows => '\\',
            Self::Linux | Self::Macos => '/',
        }
    }

    /// 路径前缀比较时是否忽略盘符字母大小写。
    pub const fn is_windows(self) -> bool {
        matches!(self, Self::Windows)
    }
}

/// 节点 A 本地挂载路径与节点 B 远端真实路径之间的双向翻译器。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathMapper {
    /// 节点 A 挂载根目录（如 `/Users/a/.berth/mounts/3/9f2a` 或 `Z:\`）。
    pub local_root: PathBuf,
    /// 节点 A 操作系统。
    pub local_os: OsKind,
    /// 节点 B 真实项目根目录（如 `/srv/app` 或 `C:\work\app`）。
    pub remote_root: String,
    /// 节点 B 操作系统。
    pub remote_os: OsKind,
}

impl PathMapper {
    /// 新建路径翻译器。
    pub fn new(
        local_root: impl Into<PathBuf>,
        local_os: OsKind,
        remote_root: impl Into<String>,
        remote_os: OsKind,
    ) -> Self {
        Self {
            local_root: local_root.into(),
            local_os,
            remote_root: remote_root.into(),
            remote_os,
        }
    }

    /// 返回规范化后的本地根路径字符串。
    pub fn local_root_str(&self) -> String {
        self.local_root.to_string_lossy().into_owned()
    }

    /// 上行翻译：若 `local` 命中 `local_root` 前缀，则翻译为节点 B 路径并返回 `Some`。
    pub fn to_remote_path(&self, local: &str) -> Option<String> {
        let local_root = self.local_root_str();
        let rel = strip_root_prefix(local, &local_root, self.local_os)?;
        Some(join_root(&self.remote_root, rel, self.remote_os))
    }

    /// 下行翻译：若 `remote` 命中 `remote_root` 前缀，则还原为节点 A 挂载路径并返回 `Some`。
    pub fn to_local_path(&self, remote: &str) -> Option<String> {
        let local_root = self.local_root_str();
        let rel = strip_root_prefix(remote, &self.remote_root, self.remote_os)?;
        Some(join_root(&local_root, rel, self.local_os))
    }

    /// 重写单个命令行参数：支持直接路径以及 `--flag=<local_root>/...` 形式。
    pub fn rewrite_arg(&self, arg: &str) -> String {
        if let Some(mapped) = self.to_remote_path(arg) {
            return mapped;
        }
        if arg.starts_with('-') {
            if let Some((flag, value)) = arg.split_once('=') {
                if let Some(mapped) = self.to_remote_path(value) {
                    return format!("{flag}={mapped}");
                }
            }
        }
        arg.to_owned()
    }

    /// 批量重写命令行参数列表。
    pub fn rewrite_argv(&self, argv: &[String]) -> Vec<String> {
        argv.iter().map(|arg| self.rewrite_arg(arg)).collect()
    }

    /// 将一行输出文本中出现的 `remote_root` 前缀全部还原为 `local_root` 及本地分隔符。
    pub fn rewrite_output_line(&self, line: &str) -> String {
        let norm_remote = normalize_root_for_match(&self.remote_root, self.remote_os);
        if norm_remote.is_empty() {
            return line.to_owned();
        }
        let local_root = self.local_root_str();
        let bytes = line.as_bytes();
        let mut out = String::with_capacity(line.len());
        let mut cursor = 0;

        while cursor < bytes.len() {
            if let Some(matched_end) =
                match_root_at(line, cursor, &norm_remote, self.remote_os)
            {
                // 检查左侧边界：避免把单词或路径中间的子串误识别为绝对根路径。
                let left_ok = if cursor == 0 {
                    true
                } else {
                    let prev = line[..cursor].chars().next_back().unwrap_or(' ');
                    is_left_boundary(prev)
                };
                if left_ok {
                    // 向后扫描直到路径结束边界。
                    let mut end = matched_end;
                    while end < bytes.len() {
                        let ch = line[end..].chars().next().unwrap();
                        if is_path_terminator(ch) {
                            break;
                        }
                        end += ch.len_utf8();
                    }
                    let candidate = &line[cursor..end];
                    if let Some(rel) = strip_root_prefix(candidate, &self.remote_root, self.remote_os)
                    {
                        out.push_str(&join_root(&local_root, rel, self.local_os));
                        cursor = end;
                        continue;
                    }
                }
            }
            let ch = line[cursor..].chars().next().unwrap();
            out.push(ch);
            cursor += ch.len_utf8();
        }

        out
    }
}

/// 流式输出行重写器：按行缓冲并将 `remote_root` 还原为 `local_root`。
///
/// 当缓冲区超过 `max_line_bytes`（默认 8 KiB）仍未收到换行符时自动 flush，
/// 避免终端进度条或无换行长输出产生卡顿。
#[derive(Debug, Clone)]
pub struct OutputLineRewriter {
    mapper: PathMapper,
    buf: Vec<u8>,
    max_line_bytes: usize,
}

impl OutputLineRewriter {
    /// 使用默认 8 KiB 行上限构造重写器。
    pub fn new(mapper: PathMapper) -> Self {
        Self::with_max_line_bytes(mapper, DEFAULT_MAX_LINE_BYTES)
    }

    /// 使用自定义单行最大缓冲字节数构造重写器。
    pub fn with_max_line_bytes(mapper: PathMapper, max_line_bytes: usize) -> Self {
        Self {
            mapper,
            buf: Vec::new(),
            max_line_bytes: max_line_bytes.max(16),
        }
    }

    /// 喂入一块原始输出字节，返回当前可立即下游写出的重写结果。
    pub fn push(&mut self, chunk: &[u8]) -> Vec<u8> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();

        // 先消费所有以 `\n` 结尾的完整行。
        while let Some(nl_pos) = self.buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=nl_pos).collect();
            self.rewrite_bytes_into(&line, &mut out);
        }

        // 若未换行但缓冲达到上限，按合法 UTF-8 边界立即 flush。
        if self.buf.len() >= self.max_line_bytes {
            let split_at = utf8_safe_prefix_len(&self.buf);
            if split_at > 0 {
                let prefix: Vec<u8> = self.buf.drain(..split_at).collect();
                self.rewrite_bytes_into(&prefix, &mut out);
            }
        }

        out
    }

    /// 在流结束时冲刷剩余未换行的缓冲内容。
    pub fn finish(&mut self) -> Vec<u8> {
        if self.buf.is_empty() {
            return Vec::new();
        }
        let rest = std::mem::take(&mut self.buf);
        let mut out = Vec::with_capacity(rest.len());
        self.rewrite_bytes_into(&rest, &mut out);
        out
    }

    fn rewrite_bytes_into(&self, bytes: &[u8], out: &mut Vec<u8>) {
        match std::str::from_utf8(bytes) {
            Ok(text) => out.extend_from_slice(self.mapper.rewrite_output_line(text).as_bytes()),
            Err(_) => out.extend_from_slice(bytes),
        }
    }
}

/// 透传给节点 B 时需要精确排除的本机环境变量名（大写比较）。
const BLOCKED_ENV_EXACT: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "USERNAME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOGNAME",
    "SHELL",
    "COMSPEC",
    "PWD",
    "OLDPWD",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "SHLVL",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "SSH_CONNECTION",
    "SSH_CLIENT",
    "SSH_TTY",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
];

/// 透传给节点 B 时需要按前缀排除的本机私密/控制环境变量前缀（大写比较）。
const BLOCKED_ENV_PREFIXES: &[&str] = &[
    "DYLD_",
    "ANTHROPIC_",
    "OPENAI_",
    "CLAUDE_",
    "GEMINI_",
    "GOOGLE_GEMINI_",
    "BERTH_REMOTE_ENV_",
    "BERTH_PROVIDER_",
];

/// 过滤环境变量：严格排除节点 A 本地路径、动态库注入与模型密钥变量，
/// 仅保留用户或工具显式设置的任务变量（如 `RUST_LOG`、`NODE_ENV`、`PYTEST_ADDOPTS`）。
pub fn filter_env(
    vars: impl IntoIterator<Item = (String, String)>,
) -> Vec<(String, String)> {
    vars.into_iter()
        .filter(|(key, _)| !is_blocked_env_key(key))
        .collect()
}

/// 判断某个环境变量名是否应被过滤。
pub fn is_blocked_env_key(key: &str) -> bool {
    if key.is_empty() {
        return true;
    }
    let upper = key.to_ascii_uppercase();
    if BLOCKED_ENV_EXACT.iter().any(|&exact| upper == exact) {
        return true;
    }
    BLOCKED_ENV_PREFIXES
        .iter()
        .any(|&prefix| upper.starts_with(prefix))
}

fn is_sep(b: u8) -> bool {
    b == b'/' || b == b'\\'
}

fn is_left_boundary(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '"' | '\'' | '(' | '[' | '{' | '<' | '=' | ':' | ',' | ';' | '|'
        )
}

fn is_path_terminator(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '"' | '\'' | '(' | ')' | '[' | ']' | '{' | '}' | '<' | '>' | ',' | ';' | ':' | '\0'
        )
}

/// 计算字节切片中最长的合法 UTF-8 前缀长度，避免在强行 flush 时截断多字节字符。
fn utf8_safe_prefix_len(buf: &[u8]) -> usize {
    match std::str::from_utf8(buf) {
        Ok(_) => buf.len(),
        Err(err) => {
            if err.error_len().is_none() {
                // 尾部是不完整的多字节 UTF-8 序列：保留尾部，flush 前面的合法部分。
                err.valid_up_to()
            } else {
                // 中间本就包含非法 UTF-8 字节（二进制输出）：整体透传。
                buf.len()
            }
        }
    }
}

/// 将根路径规范化为用于前缀匹配的统一格式（正斜杠、去除末尾多余斜杠）。
///
/// 例如：
/// - `Z:\` -> `Z:`
/// - `C:\work\app\` -> `C:/work/app`
/// - `/srv/app/` -> `/srv/app`
/// - `/` -> `/`
fn normalize_root_for_match(root: &str, os: OsKind) -> String {
    let mut s: String = root
        .chars()
        .map(|c| if c == '\\' { '/' } else { c })
        .collect();
    if os.is_windows() {
        let trimmed = s.trim_end_matches('/');
        // 盘符根如 `Z:/` 去掉尾随斜杠后保留 `Z:`。
        s = trimmed.to_owned();
    } else {
        let trimmed = s.trim_end_matches('/');
        if trimmed.is_empty() && s.starts_with('/') {
            s = "/".to_owned();
        } else {
            s = trimmed.to_owned();
        }
    }
    s
}

/// 判断 `root` 是否为 Windows 盘符根（形如 `Z:`）。
fn is_windows_drive_only(norm_root: &str) -> bool {
    let bytes = norm_root.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// 在 `text` 的 `start` 字节偏移处尝试匹配 `norm_root` 前缀；
/// 匹配成功返回匹配结束偏移（包含紧随其后的可选单个路径分隔符）。
fn match_root_at(text: &str, start: usize, norm_root: &str, os: OsKind) -> Option<usize> {
    let rest = text.get(start..)?;
    let rest_bytes = rest.as_bytes();
    let root_bytes = norm_root.as_bytes();
    if rest_bytes.len() < root_bytes.len() {
        return None;
    }

    for (idx, &rb) in root_bytes.iter().enumerate() {
        let tb = rest_bytes[idx];
        let matched = if rb == b'/' {
            is_sep(tb)
        } else if os.is_windows() && idx == 0 && rb.is_ascii_alphabetic() {
            tb.eq_ignore_ascii_case(&rb)
        } else {
            tb == rb
        };
        if !matched {
            return None;
        }
    }

    let after = start + root_bytes.len();
    // 特殊情况：Unix 根目录 `/` 本身以分隔符结尾，直接允许后续任意字符。
    if norm_root == "/" {
        return Some(after);
    }
    // Windows 盘符根（如 `Z:`）要求后面是分隔符或边界。
    if after == text.len() {
        return Some(after);
    }
    let next_byte = text.as_bytes()[after];
    if is_sep(next_byte) {
        return Some(after + 1);
    }
    // 若不是分隔符，只有在盘符根之外且遇到非路径字符（如行尾/空白/冒号）才算精确命中根目录本身。
    if !is_windows_drive_only(norm_root) {
        let next_ch = text[after..].chars().next()?;
        if is_path_terminator(next_ch) {
            return Some(after);
        }
    }
    None
}

/// 剥离 `input` 开头的 `root` 前缀，返回相对路径片段（可能为空字符串）。
fn strip_root_prefix<'a>(input: &'a str, root: &str, os: OsKind) -> Option<&'a str> {
    let norm_root = normalize_root_for_match(root, os);
    if norm_root.is_empty() {
        return None;
    }
    let input_bytes = input.as_bytes();
    let root_bytes = norm_root.as_bytes();
    if input_bytes.len() < root_bytes.len() {
        return None;
    }

    for (idx, &rb) in root_bytes.iter().enumerate() {
        let ib = input_bytes[idx];
        let matched = if rb == b'/' {
            is_sep(ib)
        } else if os.is_windows() && idx == 0 && rb.is_ascii_alphabetic() {
            ib.eq_ignore_ascii_case(&rb)
        } else {
            ib == rb
        };
        if !matched {
            return None;
        }
    }

    let tail = &input[root_bytes.len()..];
    if norm_root == "/" {
        return Some(tail.trim_start_matches(['/', '\\']));
    }
    if tail.is_empty() {
        return Some("");
    }
    if tail.starts_with('/') || tail.starts_with('\\') {
        return Some(tail.trim_start_matches(['/', '\\']));
    }
    None
}

/// 将目标根路径与相对路径按 `target_os` 的路径分隔符拼接。
fn join_root(root: &str, rel: &str, target_os: OsKind) -> String {
    let sep = target_os.separator();
    let norm = normalize_root_for_match(root, target_os);
    let base = if target_os.is_windows() {
        let converted = norm.replace('/', "\\");
        if is_windows_drive_only(&norm) {
            format!("{converted}\\")
        } else {
            converted
        }
    } else if norm == "/" {
        "/".to_owned()
    } else {
        norm
    };

    let rel_clean = rel.trim_start_matches(['/', '\\']);
    if rel_clean.is_empty() {
        return base;
    }

    let rel_converted: String = rel_clean
        .chars()
        .map(|c| if c == '/' || c == '\\' { sep } else { c })
        .collect();

    if base.ends_with(sep) {
        format!("{base}{rel_converted}")
    } else {
        format!("{base}{sep}{rel_converted}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_root(os: OsKind, is_local: bool) -> &'static str {
        match (os, is_local) {
            (OsKind::Linux, true) => "/home/alice/.berth/mounts/3/9f2a",
            (OsKind::Macos, true) => "/Users/alice/.berth/mounts/3/9f2a",
            (OsKind::Windows, true) => r"Z:\",
            (OsKind::Linux, false) => "/srv/work/app",
            (OsKind::Macos, false) => "/Users/bob/work/app",
            (OsKind::Windows, false) => r"C:\work\app",
        }
    }

    #[test]
    fn all_nine_os_combinations_roundtrip() {
        let all_os = [OsKind::Linux, OsKind::Macos, OsKind::Windows];
        for &local_os in &all_os {
            for &remote_os in &all_os {
                let local_root = sample_root(local_os, true);
                let remote_root = sample_root(remote_os, false);
                let mapper = PathMapper::new(local_root, local_os, remote_root, remote_os);

                let local_file = join_root(local_root, "src/sub/main.rs", local_os);
                let expected_remote = join_root(remote_root, "src/sub/main.rs", remote_os);

                let mapped_remote = mapper
                    .to_remote_path(&local_file)
                    .expect("local file should map to remote");
                assert_eq!(
                    mapped_remote, expected_remote,
                    "upward failed for {local_os:?} -> {remote_os:?}"
                );

                let mapped_back = mapper
                    .to_local_path(&mapped_remote)
                    .expect("remote file should map back to local");
                assert_eq!(
                    mapped_back, local_file,
                    "downward failed for {local_os:?} -> {remote_os:?}"
                );

                // 根目录本身双向映射
                let mapped_root = mapper.to_remote_path(local_root).unwrap();
                assert_eq!(mapped_root, remote_root);
                assert_eq!(mapper.to_local_path(remote_root).unwrap(), local_root);
            }
        }
    }

    #[test]
    fn windows_drive_case_insensitive_and_slash_normalization() {
        let mapper = PathMapper::new(r"Z:\", OsKind::Windows, r"C:\work\app", OsKind::Windows);

        assert_eq!(
            mapper.to_remote_path(r"z:\src\lib.rs").as_deref(),
            Some(r"C:\work\app\src\lib.rs")
        );
        assert_eq!(
            mapper.to_remote_path("z:/src/lib.rs").as_deref(),
            Some(r"C:\work\app\src\lib.rs")
        );
        assert_eq!(
            mapper.to_local_path("c:/work/app/src/lib.rs").as_deref(),
            Some(r"Z:\src\lib.rs")
        );
        // 不能误匹配同前缀的其它目录
        assert_eq!(mapper.to_local_path(r"C:\work\app2\src\lib.rs"), None);
        assert_eq!(mapper.to_remote_path(r"Y:\src\lib.rs"), None);
    }

    #[test]
    fn rewrite_argv_supports_plain_and_flag_equals_paths() {
        let mapper = PathMapper::new(
            "/Users/a/.berth/mounts/3/9f2a",
            OsKind::Macos,
            "/srv/app",
            OsKind::Linux,
        );
        let argv = vec![
            "cargo".to_owned(),
            "test".to_owned(),
            "--manifest-path=/Users/a/.berth/mounts/3/9f2a/Cargo.toml".to_owned(),
            "/Users/a/.berth/mounts/3/9f2a/src/main.rs".to_owned(),
            "/Users/a/.berth/mounts/3/9f2a_other/file.rs".to_owned(),
            "--color=always".to_owned(),
        ];
        let rewritten = mapper.rewrite_argv(&argv);
        assert_eq!(
            rewritten,
            vec![
                "cargo",
                "test",
                "--manifest-path=/srv/app/Cargo.toml",
                "/srv/app/src/main.rs",
                "/Users/a/.berth/mounts/3/9f2a_other/file.rs",
                "--color=always",
            ]
        );
    }

    #[test]
    fn output_line_rewriter_handles_chunked_streaming_and_8k_flush() {
        let mapper = PathMapper::new(
            "/Users/a/.berth/mounts/3/9f2a",
            OsKind::Macos,
            r"C:\work\app",
            OsKind::Windows,
        );
        let mut rewriter = OutputLineRewriter::new(mapper.clone());

        // 跨多个小分片到达的一行报错，包含 Windows 路径 + 行号列号
        let full = "error[E0308]: at c:\\work\\app\\src\\main.rs:42:10\n";
        let mut collected = Vec::new();
        for chunk in full.as_bytes().chunks(5) {
            collected.extend_from_slice(&rewriter.push(chunk));
        }
        collected.extend_from_slice(&rewriter.finish());
        assert_eq!(
            String::from_utf8(collected).unwrap(),
            "error[E0308]: at /Users/a/.berth/mounts/3/9f2a/src/main.rs:42:10\n"
        );

        // 超过 8 KiB 未换行时应立即 flush，不无限积压
        let mut long_rewriter = OutputLineRewriter::new(mapper);
        let big_chunk = ".".repeat(DEFAULT_MAX_LINE_BYTES + 128);
        let flushed = long_rewriter.push(big_chunk.as_bytes());
        assert_eq!(flushed.len(), DEFAULT_MAX_LINE_BYTES + 128);
        assert!(long_rewriter.finish().is_empty());
    }

    #[test]
    fn filter_env_removes_local_secrets_and_paths_keeps_task_vars() {
        let raw = vec![
            ("PATH".to_owned(), "/usr/bin".to_owned()),
            ("HOME".to_owned(), "/Users/a".to_owned()),
            ("USER".to_owned(), "alice".to_owned()),
            ("SHELL".to_owned(), "/bin/zsh".to_owned()),
            ("LD_PRELOAD".to_owned(), "/tmp/evil.so".to_owned()),
            ("DYLD_INSERT_LIBRARIES".to_owned(), "/tmp/a.dylib".to_owned()),
            ("ANTHROPIC_API_KEY".to_owned(), "sk-ant-xxx".to_owned()),
            ("OPENAI_API_KEY".to_owned(), "sk-xxx".to_owned()),
            ("CLAUDE_CODE_SHELL".to_owned(), "/tmp/shim".to_owned()),
            ("BERTH_REMOTE_ENV_TOKEN".to_owned(), "secret".to_owned()),
            ("RUST_LOG".to_owned(), "debug".to_owned()),
            ("NODE_ENV".to_owned(), "test".to_owned()),
            ("PYTEST_ADDOPTS".to_owned(), "-q".to_owned()),
        ];
        let filtered = filter_env(raw);
        assert_eq!(
            filtered,
            vec![
                ("RUST_LOG".to_owned(), "debug".to_owned()),
                ("NODE_ENV".to_owned(), "test".to_owned()),
                ("PYTEST_ADDOPTS".to_owned(), "-q".to_owned()),
            ]
        );
    }
}
