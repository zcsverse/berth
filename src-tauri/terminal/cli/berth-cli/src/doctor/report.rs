//! 上报问题：拼好并脱敏，查有没有相似的已有问题，给出草稿。
//!
//! 这里只出草稿，不提交、不碰任何凭证。用户看过、同意后怎么交由用户定：本机登录了 `gh` 时 Agent 用它提交，
//! 没有时在 Berth 浏览器里打开填好的页面。

use std::time::Duration;

use serde_json::{json, Value};

use super::redact::{redact, Known};
use super::Report;

/// 收问题的公开仓库，只在这里写。
const REPO: &str = "zcsverse/berth";
/// 网址再转码一遍后的上限：未登录时 GitHub 把整个网址放进登录跳转的参数里。
/// 2026-12 在 Berth 浏览器里实测 5780 能打开，6380 返回 500（请求头合计约 8 KB），再长就丢掉内容
/// 只剩登录页；用户自己的 Cookie 会更长，再留些余量。
const MAX_URL: usize = 5000;
const MAX_TITLE_CHARS: usize = 120;
/// 链接放不下全文时，让 Agent 把全文填进已经打开的页面，不用用户手动粘贴。
const CUT: &str = "\n\nThe text was too long for a link and was cut on the page. Use berth_browser `snapshot`, then `fill` the description box with everything below the title line, exactly as given. If the user is not signed in to GitHub yet, do it after they sign in.";
const SEARCH_TIMEOUT: Duration = Duration::from_secs(6);
const MAX_SIMILAR: usize = 5;

pub(crate) struct Issue {
    pub(crate) title: String,
    pub(crate) problem: String,
    pub(crate) steps: Option<String>,
    pub(crate) expected: Option<String>,
}

/// 脱敏后的标题与正文。
#[derive(Debug)]
struct Draft {
    title: String,
    /// 用户写的部分。
    story: String,
    /// 环境与检查结果。
    checks: String,
}

impl Draft {
    fn text(&self) -> String {
        format!("\n\nTitle: {}\n\n{}\n\n{}", self.title, self.story, self.checks)
    }
}

/// 返回给 Agent 的说明：打开了什么、有哪些相似问题、填进去的全文。
pub(crate) async fn report(issue: Issue) -> Result<String, String> {
    let checks = super::local(None, None).await;
    let (known, names_known) = known_names().await;
    let draft = compose(&issue, &checks, &known);
    let similar = similar(&draft.title).await;
    if gh_ready().await {
        let out = outcome(&format!("Draft ready; nothing has been submitted. Show it to the user. Once they agree, submit it with `gh issue create -R {REPO} --title <title> --body-file -` and give them the link; if they would rather use the web page, open https://github.com/{REPO}/issues/new."), names_known, similar);
        return Ok(out + &draft.text());
    }
    let (url, cut) = issue_url(&draft);

    let target = url.clone();
    let opened = crate::gui_client::browser_action;
    let opened = tokio::task::spawn_blocking(move || opened(json!({ "action": "open", "url": target })))
        .await
        .map_err(|error| error.to_string())?;

    let mut out = match opened {
        Ok(_) => "Opened a prefilled issue page in the Berth browser.".to_owned(),
        Err(error) => format!("Could not open the page ({}); give the user this link:\n{url}\n", error.message),
    };
    out += " Nothing has been submitted: the user reviews it there and submits it, or tells you to.";
    let mut out = outcome(&out, names_known, similar);
    if cut {
        out += CUT;
    }
    Ok(out + &draft.text())
}

/// 本机装了 `gh` 并登录过（只看本地凭证，不联网、不读出内容）。
async fn gh_ready() -> bool {
    let status = tokio::process::Command::new("gh")
        .args(["auth", "token", "--hostname", "github.com"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .status();
    matches!(tokio::time::timeout(Duration::from_secs(5), status).await, Ok(Ok(status)) if status.success())
}

/// 开头一句加上要提醒用户的事。
fn outcome(head: &str, names_known: bool, similar: Result<Vec<String>, String>) -> String {
    let mut out = head.to_owned();
    if !names_known {
        out += "\nThe names of the other devices could not be looked up, so they may not have been removed; ask the user to check.";
    }
    out += &match similar {
        Ok(found) if found.is_empty() => "\n\nNo similar issue found.".to_owned(),
        Ok(found) => format!("\n\nPossibly the same problem, ask the user before filing another:\n{}", found.join("\n")),
        Err(error) => format!("\n\nCould not check for similar issues: {error}"),
    };
    out
}

/// 本机名字加上组网里的设备名与节点地址；拿不到设备清单时第二项为假。
async fn known_names() -> (Known, bool) {
    let mut known = Known::local();
    let snapshot = tokio::time::timeout(super::PROBE_TIMEOUT, crate::mesh_ops::fetch_mesh_devices(None, false)).await;
    let Ok(Ok(snapshot)) = snapshot else { return (known, false) };
    // 日志里的节点地址只写前 10 位。
    let node = |id: String| [id.chars().take(10).collect(), id];
    let own = snapshot.local_device_name.into_iter().chain(snapshot.local_node_id.into_iter().flat_map(node));
    let others = snapshot.devices.into_iter().flat_map(|device| [device.name].into_iter().chain(node(device.node_id)));
    known.names.extend(own.chain(others).map(|name| (name, "<device>")));
    (known, snapshot.hub_error.is_none())
}

fn compose(issue: &Issue, checks: &Report, known: &Known) -> Draft {
    let title = issue.title.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut story = format!("### 现象\n\n{}", issue.problem.trim());
    for (heading, text) in [("复现步骤", &issue.steps), ("预期", &issue.expected)] {
        if let Some(text) = text {
            story += &format!("\n\n### {heading}\n\n{}", text.trim());
        }
    }
    let mut lines = format!("### 环境\n\nBerth {} · {} {}", checks.version, checks.os, checks.arch);
    let problems: Vec<String> = checks
        .sections
        .iter()
        .flat_map(|section| section.problems.iter().map(move |problem| format!("- {}: {problem}", section.name)))
        .collect();
    if !problems.is_empty() {
        lines += &format!("\n\n### 检查发现\n\n{}", problems.join("\n"));
    }
    Draft {
        // 先脱敏再截断：反过来会把密钥切成认不出的半截。
        title: redact(&title, known).chars().take(MAX_TITLE_CHARS).collect(),
        story: redact(&story, known),
        checks: redact(&lines, known),
    }
}

/// 一段网址放进登录跳转后的长度。
fn login_len(part: &str) -> usize {
    urlencoding::encode(part).len()
}

/// 填好的新建页网址，以及有没有截断。先舍检查结果，再舍用户写的末尾。
fn issue_url(draft: &Draft) -> (String, bool) {
    const NOTE: &str = "\n\n（内容过长，已截断）";
    let head = format!("https://github.com/{REPO}/issues/new?title={}&body=", urlencoding::encode(&draft.title));
    let full = format!("{}\n\n{}", draft.story, draft.checks);
    let encoded = urlencoding::encode(&full);
    if login_len(&head) + login_len(&encoded) <= MAX_URL {
        return (head + &encoded, false);
    }
    let mut room = MAX_URL - login_len(&head) - login_len(&urlencoding::encode(NOTE));
    let mut url = head;
    for c in full.chars() {
        let mut buffer = [0; 4];
        let piece = urlencoding::encode(c.encode_utf8(&mut buffer)).into_owned();
        let cost = login_len(&piece);
        if cost > room {
            break;
        }
        room -= cost;
        url += &piece;
    }
    (url + &urlencoding::encode(NOTE), true)
}

/// 查重用的词：只取自脱敏后的标题，占位符不要。用 `OR` 连：全部命中太苛刻，GitHub 会把最像的排前面。
/// 转小写，标题里的 `OR` / `NOT` 才不会被当成搜索语法。
fn keywords(title: &str) -> String {
    static PLACEHOLDER: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new("<[a-z]+>").expect("valid regex"));
    PLACEHOLDER
        .replace_all(title, " ")
        .split(|c: char| !c.is_alphanumeric() && !matches!(c, '-' | '_'))
        .map(|word| word.trim_matches('-'))
        .filter(|word| !word.is_empty())
        .take(6)
        .map(str::to_lowercase)
        .collect::<Vec<_>>()
        .join(" OR ")
}

/// 相似的已有问题，每条一行「#号 标题 (状态) 网址」。
async fn similar(title: &str) -> Result<Vec<String>, String> {
    let words = keywords(title);
    if words.is_empty() {
        return Ok(Vec::new());
    }
    // 与自更新一样用系统 curl；`-q` 不读用户的 curlrc，免得带上别的请求头。
    let output = tokio::process::Command::new("curl")
        .args(["-q", "-fsSG", "-A", "Berth", "--max-time", "5", "https://api.github.com/search/issues"])
        .args(["-d", &format!("per_page={MAX_SIMILAR}"), "--data-urlencode"])
        .arg(format!("q=repo:{REPO} is:issue {words}"))
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(SEARCH_TIMEOUT, output)
        .await
        .map_err(|_| "no answer from GitHub".to_owned())?
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    parse_similar(&output.stdout)
}

fn parse_similar(body: &[u8]) -> Result<Vec<String>, String> {
    let found: Value = serde_json::from_slice(body).map_err(|_| "GitHub gave an unexpected answer".to_owned())?;
    let items = found["items"].as_array().ok_or("GitHub gave an unexpected answer")?;
    let line = |item: &Value| {
        let title: String = item["title"].as_str()?.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(100).collect();
        let (number, state) = (item["number"].as_u64()?, item["state"].as_str()?);
        Some(format!("- #{number} {title} ({state}) https://github.com/{REPO}/issues/{number}"))
    };
    Ok(items.iter().filter_map(line).take(MAX_SIMILAR).collect())
}

#[cfg(test)]
mod tests {
    use super::super::Section;
    use super::*;

    fn draft(problem: &str) -> Draft {
        let known = Known { homes: vec!["/home/kim".into()], names: vec![("kim".into(), "<user>"), ("Kim-Mac".into(), "<device>")] };
        let section = Section {
            name: "logs".into(),
            problems: vec!["2× connect 10.1.2.3 from Kim-Mac failed, token=abc".into()],
            notes: vec!["note about kim".into()],
            ..Section::default()
        };
        let checks = Report { version: "1.2.3".into(), os: "linux".into(), arch: "x86_64".into(), sections: vec![section] };
        let issue = Issue {
            title: "Kim-Mac 的终端\n打不开 key=sk-abcdefgh12345".into(),
            problem: problem.into(),
            steps: Some("1. 打开 /home/kim/Project/acme".into()),
            expected: None,
        };
        compose(&issue, &checks, &known)
    }

    #[test]
    fn the_window_never_reaches_a_report() {
        let check: super::super::Check = serde_json::from_value(json!({
            "version": "1", "os": "linux", "arch": "x86_64",
            "sections": [{ "name": "logs", "problems": ["boom"], "notes": [] }],
            "ui": { "screenshot": "/run/SECRET.png", "sourceDir": "/home/SECRET/repo", "page": {
                "sidebar": "SECRET", "panes": [{ "pane": "main", "shows": "file SECRET.md" }],
                "view": "file SECRET.md",
                "timeline": [{ "at": 1, "kind": "click", "text": "button \"SECRET\"" }],
            } },
        }))
        .unwrap();
        assert!(check.render().contains("SECRET"));
        // 上报的入参就是 `Report`：窗口那部分不在里面，日志等照常。
        let issue = Issue { title: "t".into(), problem: "p".into(), steps: None, expected: None };
        let draft = compose(&issue, &check.report, &Known { homes: vec![], names: vec![] });
        assert!(draft.checks.contains("boom"));
        let sent = format!("{draft:?}{}", serde_json::to_string(&check.report).unwrap());
        assert!(!sent.contains("SECRET"), "{sent}");
    }

    #[test]
    fn everything_sent_is_redacted_and_stays_useful() {
        let (url, cut) = issue_url(&draft("登录 https://a.example/x?code=99 后报错"));
        assert!(!cut);
        let url = urlencoding::decode(&url).unwrap();
        assert!(url.starts_with("https://github.com/zcsverse/berth/issues/new?title=<device> 的终端 打不开 "), "{url}");
        for private in ["kim", "Kim", "acme", "sk-", "code=99", "10.1.2.3", "token=abc", "note about"] {
            assert!(!url.contains(private), "{private} leaked: {url}");
        }
        for useful in ["### 现象", "### 复现步骤", "Berth 1.2.3 · linux x86_64", "- logs: 2× connect <ip>"] {
            assert!(url.contains(useful), "{useful} missing: {url}");
        }
        assert!(!url.contains("### 预期"));
    }

    #[test]
    fn long_text_is_cut_to_a_link_that_still_works() {
        let (url, cut) = issue_url(&draft(&"很长的描述 & more ".repeat(500)));
        assert!(cut && login_len(&url) <= MAX_URL && login_len(&url) > MAX_URL - 20, "{}", login_len(&url));
        let text = urlencoding::decode(&url).expect("cut on a character boundary").into_owned();
        assert!(text.ends_with("（内容过长，已截断）"));
        // 标题最长时也还有正文的位置。
        let title = "长".repeat(MAX_TITLE_CHARS);
        let (url, _) = issue_url(&Draft { title, story: "长".repeat(9000), checks: String::new() });
        assert!(login_len(&url) <= MAX_URL && urlencoding::decode(&url).unwrap().contains("body=长长"));
    }

    #[test]
    fn a_secret_across_the_title_limit_is_not_sent_in_half() {
        let issue = Issue { title: format!("{} sk-abcdefgh1234567890", "x".repeat(112)), problem: "p".into(), steps: None, expected: None };
        let checks = Report { version: "1".into(), os: "linux".into(), arch: "x86_64".into(), sections: vec![] };
        assert!(!compose(&issue, &checks, &Known::default()).title.contains("sk-"));
    }

    #[test]
    fn search_uses_only_plain_words_from_the_redacted_title() {
        assert_eq!(keywords("<device> 的终端 打不开: \"boom\" repo:evil/x <secret>"), "的终端 OR 打不开 OR boom OR repo OR evil OR x");
        assert_eq!(keywords("<user> <path>"), "");
        assert!(keywords(&draft("p").title).starts_with("的终端 OR 打不开 OR key"));
    }

    #[test]
    fn similar_issues_are_listed_or_the_reason_given() {
        let body = json!({ "items": [{ "number": 7, "title": "a\n b", "state": "open", "html_url": "https://evil.example" }] });
        assert_eq!(parse_similar(body.to_string().as_bytes()).unwrap(), ["- #7 a b (open) https://github.com/zcsverse/berth/issues/7"]);
        assert!(parse_similar(b"<html>").is_err() && parse_similar(b"{}").is_err());
    }
}
