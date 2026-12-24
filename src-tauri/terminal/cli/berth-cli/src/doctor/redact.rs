//! 上报前去掉能认出用户的内容。拿不准时宁可多去掉：少一段路径不影响定位，漏一个密钥收不回来。

use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::LazyLock;

use regex::{Captures, Regex};

/// 本机已知的、正则认不出来的名字。
#[derive(Default)]
pub(super) struct Known {
    /// 家目录的各种写法。
    pub(super) homes: Vec<String>,
    /// （要去掉的字面值, 换成什么）。
    pub(super) names: Vec<(String, &'static str)>,
}

impl Known {
    /// 用户名、主机名、家目录；设备名由调用方补。
    pub(super) fn local() -> Self {
        let mut known = Self::default();
        for key in ["HOME", "USERPROFILE"] {
            let Some(home) = std::env::var_os(key).filter(|home| home.len() > 1) else { continue };
            let home = std::path::PathBuf::from(home);
            known.homes.extend(home.canonicalize().ok().map(|path| path.to_string_lossy().into_owned()));
            known.homes.push(home.to_string_lossy().into_owned());
            known.names.extend(home.file_name().map(|name| (name.to_string_lossy().into_owned(), "<user>")));
        }
        for (keys, label) in [(["USER", "LOGNAME", "USERNAME"], "<user>"), (["HOSTNAME", "COMPUTERNAME", "HOST"], "<host>")] {
            known.names.extend(keys.iter().filter_map(|key| Some((std::env::var(key).ok()?, label))));
        }
        #[cfg(unix)]
        {
            let host = rustix::system::uname().nodename().to_string_lossy().into_owned();
            known.names.extend(host.split('.').next().map(|short| (short.to_owned(), "<host>")));
            known.names.push((host, "<host>"));
        }
        known
    }

    fn apply(&self, text: &str) -> String {
        // 这些名字谁都有，去掉只会把句子弄乱。
        const COMMON: [&str; 6] = ["root", "user", "admin", "localhost", "berth", "home"];
        let mut names: Vec<_> = self
            .names
            .iter()
            .filter(|(name, _)| name.trim().chars().count() > 1 && !COMMON.contains(&name.to_lowercase().as_str()))
            .collect();
        // 长的先换，免得短名把长名拆成半截。
        names.sort_by_key(|(name, _)| std::cmp::Reverse(name.len()));
        names.iter().fold(text.to_owned(), |text, (name, label)| replace_word(&text, name.trim(), label))
    }
}

/// 不分大小写地替换整个词；紧挨着的字母数字不算（`kim` 不动 `kimchi`），中文没有词界，直接换。
fn replace_word(text: &str, name: &str, label: &str) -> String {
    let Ok(pattern) = Regex::new(&format!("(?i){}", regex::escape(name))) else { return text.to_owned() };
    let (first, last) = (name.chars().next(), name.chars().next_back());
    let joined = |edge: Option<char>, next: Option<char>| {
        edge.is_some_and(|c| c.is_ascii_alphanumeric()) && next.is_some_and(|c| c.is_ascii_alphanumeric())
    };
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    for found in pattern.find_iter(text) {
        let before = text[..found.start()].chars().next_back();
        let after = text[found.end()..].chars().next();
        if joined(first, before) || joined(last, after) {
            continue;
        }
        out += &text[copied..found.start()];
        out += label;
        copied = found.end();
    }
    out + &text[copied..]
}

type Replace = fn(&Captures) -> String;

fn keep_first(captures: &Captures) -> String {
    format!("{}<secret>", &captures[1])
}

fn secret(_: &Captures) -> String {
    "<secret>".into()
}

/// 只留协议、主机与路径；查询参数、片段和用户名口令都去掉。
fn url(captures: &Captures) -> String {
    let host = captures[2].rsplit('@').next().unwrap_or_default();
    let query = if captures.get(4).is_some() { "?<removed>" } else { "" };
    format!("{}{host}{}{query}", &captures[1], &captures[3])
}

/// 家目录下只留程序自己的点目录，其余可能带项目或公司的名字。
fn home_path(captures: &Captures) -> String {
    let rest = &captures[1];
    let own = [".", "Library", "AppData"].iter().any(|prefix| rest.starts_with(prefix));
    if own { format!("~/{rest}") } else { "~/<path>".into() }
}

fn ipv4(captures: &Captures) -> String {
    match captures[0].parse::<Ipv4Addr>() {
        Ok(ip) if !ip.is_loopback() && !ip.is_unspecified() => "<ip>".into(),
        _ => captures[0].to_owned(),
    }
}

/// 匹配到的是整个带冒号的词，解析得了才算地址，`core::remote` 这类不会被拦腰换掉。
fn ipv6(captures: &Captures) -> String {
    let address = captures[0].split('%').next().unwrap_or_default();
    let trimmed = address.trim_end_matches(['.', ':']);
    match address.parse::<Ipv6Addr>().or_else(|_| trimmed.parse()) {
        Ok(ip) if !ip.is_loopback() && !ip.is_unspecified() => "<ip>".into(),
        _ => captures[0].to_owned(),
    }
}

/// 又长又混着数字的串：节点地址、会话 id、不认识的令牌。只有字母的是普通标识符。
fn opaque(captures: &Captures) -> String {
    let text = &captures[0];
    let mixed = text.contains(|c: char| c.is_ascii_digit()) && text.contains(|c: char| c.is_ascii_alphabetic());
    if mixed { "<id>".into() } else { text.to_owned() }
}

/// 按顺序执行：先整段的密钥，再网址和邮箱，再路径，最后地址与长串。
static RULES: LazyLock<Vec<(Regex, Replace)>> = LazyLock::new(|| {
    let rules: [(&str, Replace); 20] = [
        (r"-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)", secret),
        (r#"(?i)((?:authorization|cookie)\\*["']?\s*[:=]\s*)[^\r\n]+"#, keep_first),
        (r"(?i)\b(bearer\s+|basic\s+)[A-Za-z0-9._~+/=-]{8,}", keep_first),
        (r"\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?", secret),
        (r"\b(?:sk|pk|rk)[-_][\w-]{8,}|\bgh[a-z]_\w{16,}|\bgithub_pat_\w+|\bglpat-[\w-]+|\bxox[a-z]-[\w-]+|\b(?:AKIA|ASIA)[0-9A-Z]{12,}|\bAIza[\w-]{20,}|\b(?:hf|npm)_\w{16,}", secret),
        (r#"(?i)([a-z][a-z0-9+.-]*://)([^\s/?#"'<>`，。；）]*)([^\s?#"'<>`，。；）]*)([?#][^\s"'`，。；）]*)?"#, url),
        (
            r#"(?i)([\w.-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|passw(?:or)?d|passphrase|credentials?|密码|口令|密钥|令牌)[\w-]*\\*["']?\s*(?:[:=：]|\bis\b|是|为)\s*)(?:\\*"[^"]*"|'[^']*'|[^\s,;&"'，。；]+)"#,
            keep_first,
        ),
        (r#"(?i)(--?[\w-]*(?:key|token|secret|password|pass)\s+)(?:"[^"]*"|'[^']*'|[^\s-]\S*)"#, keep_first),
        (r"(?i)[\w.+-]+@[\w-]+(?:\.[\w-]+)+", |_| "<email>".into()),
        // 引号里的路径可能带空格，整段处理。
        (r#""(?:/home/|/Users/|~/|(?i:[a-z]:[\\/]+Users[\\/]+))[^"\r\n]*""#, |_| "\"~/<path>\"".into()),
        (r"'(?:/home/|/Users/|~/|(?i:[a-z]:[\\/]+Users[\\/]+))[^'\r\n]*'", |_| "'~/<path>'".into()),
        (r"(?i)%2F(?:home|Users)%2F[^\s]*", |_| "~/<path>".into()),
        // Agent 把目录名拍平成 `-home-<用户>-<项目>`。
        (r"-(?:home|Users)-[\w.-]+", |_| "<path>".into()),
        (r#"(?i)(?:/home|/Users|/root|\b[a-z]:[\\/]+Users)[\\/]+[^\\/\s"'<>:,;)，。；）]+"#, |_| "~".into()),
        (r#"~[\\/]+([^\s"'<>|:*?,;)，。；）]+)"#, home_path),
        (r"(?i)\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b", |_| "<mac>".into()),
        (r"[0-9A-Za-z_.]*:[0-9A-Za-z_:.]*:[0-9A-Za-z_:.]*(?:%[0-9A-Za-z]+)?", ipv6),
        (r"\b\d{1,3}(?:\.\d{1,3}){3}\b", ipv4),
        (r"(?i)[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal|ts\.net)\b", |_| "<host>".into()),
        (r"[A-Za-z0-9_+-]{32,}={0,2}", opaque),
    ];
    // 词界按 ASCII 算：汉字也是「词」，否则「连 10.0.0.1 失败」不空格就认不出来。
    let compile = |pattern: &str| Regex::new(&pattern.replace(r"\b", r"(?-u:\b)")).expect("valid regex");
    rules.into_iter().map(|(pattern, replace)| (compile(pattern), replace)).collect()
});

pub(super) fn redact(text: &str, known: &Known) -> String {
    let mut homes: Vec<&String> = known.homes.iter().collect();
    homes.sort_by_key(|home| std::cmp::Reverse(home.len()));
    // 家目录不一定在 /home 下，先换成 `~`，后面同一套规则处理。
    let text = homes.iter().fold(text.to_owned(), |text, home| replace_word(&text, home, "~"));
    let text = RULES.iter().fold(text, |text, (pattern, replace)| pattern.replace_all(&text, replace).into_owned());
    known.apply(&text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn known() -> Known {
        Known {
            homes: vec!["/data/people/kim".into()],
            names: vec![
                ("kim".into(), "<user>"),
                ("kim-desk".into(), "<host>"),
                ("Kim 的 Mac".into(), "<device>"),
                ("书房主机".into(), "<device>"),
                ("root".into(), "<user>"),
            ],
        }
    }

    fn check(cases: &[(&str, &str)]) {
        for (input, expected) in cases {
            assert_eq!(redact(input, &known()), *expected, "input: {input}");
        }
    }

    #[test]
    fn secrets() {
        check(&[
            ("api_key=abc123", "api_key=<secret>"),
            (r#"{"OPENAI_API_KEY": "a b c"}"#, r#"{"OPENAI_API_KEY": <secret>}"#),
            (r#"-d "{\"api_key\": \"abc\", \"n\": 1}""#, r#"-d "{\"api_key\": <secret>, \"n\": 1}""#),
            ("password is hunter2, then", "password is <secret>, then"),
            ("密码是 hunter2。", "密码是 <secret>。"),
            ("令牌：abc", "令牌：<secret>"),
            ("run --token abc --verbose", "run --token <secret> --verbose"),
            ("Authorization: Basic dXNlcjpwYXNz", "Authorization: <secret>"),
            ("Cookie: a=1; b=2\nnext", "Cookie: <secret>\nnext"),
            ("sent Bearer abcdefgh.ijk", "sent Bearer <secret>"),
            ("sk-ant-api03-abcDEF_123", "<secret>"),
            // 假密钥拆开写：publish-public 会拦下源码里完整的密钥样式
            (concat!("ghp", "_abcdefghijklmnopqrstuvwxyz012345"), "<secret>"),
            ("github_pat_11ABC_def", "<secret>"),
            ("用了sk-abcdefgh12345之后", "用了<secret>"),
            ("AKIAIOSFODNN7EXAMPLE", "<secret>"),
            ("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", "<secret>"),
            (concat!("a -----BEGIN RSA", " PRIVATE KEY-----\nMII\n-----END RSA PRIVATE KEY----- b"), "a <secret> b"),
            (concat!("-----BEGIN", " PRIVATE KEY-----\nMII cut"), "<secret>"),
        ]);
    }

    #[test]
    fn urls_and_emails() {
        check(&[
            ("open https://example.com/a?token=x&u=1#frag now", "open https://example.com/a?<removed> now"),
            ("https://kim:pw@example.com/a", "https://example.com/a"),
            ("see http://100.64.0.8:21/x", "see http://<ip>:21/x"),
            ("见 https://example.com/a?x=1。然后", "见 https://example.com/a?<removed>。然后"),
            ("mail kim.lee+x@corp.example.com", "mail <email>"),
            ("file:///home/kim/Project/acme/a.md", "file://~/<path>"),
            ("git@github.com:acme/app.git", "<email>:acme/app.git"),
        ]);
    }

    #[test]
    fn paths_and_names() {
        check(&[
            ("/home/kim/Project/acme/src/a.rs:12", "~/<path>:12"),
            ("/Users/someone/Documents/x.docx", "~/<path>"),
            (r"C:\Users\Kim\Desktop\acme\x.txt", "~/<path>"),
            (r"C:\\Users\\Kim\\AppData\\Roaming\\berth", r"~/AppData\\Roaming\\berth"),
            ("/home/kim/.berth/tools/pi/launch.js", "~/.berth/tools/pi/launch.js"),
            ("/data/people/kim/.berth/logs", "~/.berth/logs"),
            ("/data/people/kim/acme", "~/<path>"),
            (r#"open "/Users/kim/My Work/acme plan.docx" failed"#, r#"open "~/<path>" failed"#),
            ("~/.claude/projects/-home-kim-Project-acme/x.jsonl", "~/.claude/projects/<path>/x.jsonl"),
            ("cwd=%2Fhome%2Fkim%2Facme", "cwd=~/<path>"),
            ("ssh Kim@kim-desk failed", "ssh <user>@<host> failed"),
            ("connected to Kim 的 Mac and 书房主机的终端", "connected to <device> and <device>的终端"),
            // 不是整个词、谁都有的名字不动。
            ("kimchi as root", "kimchi as root"),
        ]);
    }

    #[test]
    fn addresses_and_ids() {
        check(&[
            ("from 192.168.1.20:8080", "from <ip>:8080"),
            ("on 127.0.0.1:40797 and 0.0.0.0", "on 127.0.0.1:40797 and 0.0.0.0"),
            ("at fe80::1ff:fe23:4567:890a%eth0", "at <ip>"),
            ("连fe80::1失败，再连10.1.2.3也失败；见书房.local", "连<ip>失败，再连<ip>也失败；<host>"),
            ("reached 2001:db8::7.", "reached <ip>"),
            ("[2001:db8::1]:443 and ::1", "[<ip>]:443 and ::1"),
            ("mac 3c:22:fb:0a:1b:2c", "mac <mac>"),
            ("via mini-7.local and box.tail1234.ts.net", "via <host> and <host>"),
            ("node 9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0", "node <id>"),
            ("id 5cc72b04-cc67-4a57-b9ce-d8d5f43f8303", "id <id>"),
        ]);
    }

    /// 定位问题要用的内容原样留下。
    #[test]
    fn ordinary_diagnostics_survive() {
        for text in [
            "Berth 0.43.7 on linux x86_64",
            "last 2026-12-23T09:35:06Z, took 13302ms",
            "berth_core::remote::listen: connection reset (os error 104)",
            "error[E0425]: cannot find value at src/main.rs:12:5",
            "plugin pi/launch.js: missing contributes.launchbar",
            "1. 打开终端 2. 运行 `berth doctor` 3. 看到 std::sync::Mutex",
        ] {
            assert_eq!(redact(text, &known()), text);
        }
    }

    #[test]
    fn redacting_twice_changes_nothing() {
        let text = "Kim@kim-desk /home/kim/acme token=abc https://a.b/c?d=1 10.0.0.1 a@b.co";
        let once = redact(text, &known());
        assert_eq!(redact(&once, &known()), once);
    }
}
