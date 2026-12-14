//! 单文件事项 `<空间目录>/tasks/<MM-DD-slug>.md`：一件事一个文件，从「想法」到「已完成」。
//! frontmatter：title / type（猜想 / 任务）/ status / steps / sessions；正文两节：
//! 「## 我的想法」只有用户改，「## Agent」是 Agent 的补充、对齐、反驳和结论，都随时更新。
//! 步骤在 frontmatter 的 `steps`：id / title / do / change / verify / commit（`berth task step` 写）。
//! status 只由 `berth task` 命令与任务页写；分支、worktree、群这些本机绑定仍在 `local/tasks.json`。
//! 旧任务（目录 + task.json + prd.md）照旧可读，不迁移；旧文件里的其他小节原样保留。

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::fsutil::{self, MAX_ARTIFACT_BYTES};
use super::state::Live;
use super::{TaskError, TaskResult};

/// 只有用户的想法（和 Agent 的回应），还没开工。
pub(crate) const IDEA: &str = "想法";
/// 旧状态：读作「想法」。
const PLANNING: &str = "规划中";
pub(crate) const RUNNING: &str = "进行中";
pub(crate) const DONE: &str = "已完成";
pub(crate) const ABANDONED: &str = "已放弃";

/// 事项类型（frontmatter `type`）：猜想要验证、写结论；任务要动手、有步骤。没写的旧文件算任务。
pub(crate) const KINDS: [&str; 2] = ["猜想", "任务"];

/// 还没填的占位；开工前必须换掉。
const TODO: &str = "待补充";

/// 一步：短标题、做什么、改哪里、怎么验证；`commit` 由 `berth task step` 写入。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileStep {
    pub id: String,
    /// 列表里显示的短标题；详细内容在 `do`。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    #[serde(rename = "do", default)]
    pub action: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub change: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub verify: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

/// 归档时关联到的一个会话。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileSession {
    pub agent: String,
    pub id: String,
    #[serde(default)]
    pub title: String,
    /// 会话目录：任务页按它打开原会话。
    #[serde(default)]
    pub cwd: String,
}

/// 用户的想法一节。
pub(crate) const IDEA_SECTION: &str = "我的想法";

/// 用户的想法一节与 Agent 一节。
pub(crate) const AGENT_SECTION: &str = "Agent";

/// 新事项的正文：用户的原话放进「我的想法」，`agent` 放进「Agent」（可空，等 Agent 写）。
pub(crate) fn skeleton(idea: &str, agent: &str) -> String {
    let part = |heading: &str, content: &str| match content.trim() {
        "" => format!("## {heading}\n"),
        content => format!("## {heading}\n\n{content}\n"),
    };
    format!("{}\n{}", part(IDEA_SECTION, idea), part(AGENT_SECTION, agent))
}

pub(crate) fn is_file_task(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "md") && path.is_file()
}

pub(crate) fn read(path: &Path) -> TaskResult<String> {
    fsutil::read_text(path, MAX_ARTIFACT_BYTES)
}

fn malformed(path: &Path, error: impl std::fmt::Display) -> TaskError {
    TaskError::new(
        "invalid_json",
        format!("Malformed frontmatter in {}: {error}", path.display()),
    )
}

fn mapping(path: &Path, text: &str) -> TaskResult<serde_yaml::Mapping> {
    let frontmatter = split_frontmatter(text).0.unwrap_or_default();
    match serde_yaml::from_str(frontmatter).map_err(|error| malformed(path, error))? {
        serde_yaml::Value::Mapping(map) => Ok(map),
        serde_yaml::Value::Null => Ok(Default::default()),
        _ => Err(malformed(path, "not a mapping")),
    }
}

/// frontmatter 转成与 task.json 同形的记录（title / status / idea / steps）。
pub(crate) fn record(path: &Path) -> TaskResult<Value> {
    let map = mapping(path, &read(path)?)?;
    serde_json::to_value(map).map_err(|error| malformed(path, error))
}

/// 记录里的步骤；`steps` 写坏时报出原因，不当成没有步骤。
pub(crate) fn steps(record: &Value) -> TaskResult<Vec<FileStep>> {
    match record.get("steps") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(steps) => serde_json::from_value(steps.clone()).map_err(|error| {
            TaskError::new("invalid_json", format!("Malformed steps: {error}"))
        }),
    }
}

/// 记录里的会话；写坏时当没有，不影响读任务。
pub(crate) fn sessions(record: &Value) -> Vec<FileSession> {
    record
        .get("sessions")
        .and_then(|sessions| serde_json::from_value(sessions.clone()).ok())
        .unwrap_or_default()
}

/// 去掉 frontmatter 的正文（任务页编辑的就是它）。
pub(crate) fn body(text: &str) -> &str {
    split_frontmatter(text).1
}

pub(crate) fn compose(map: &serde_yaml::Mapping, body: &str) -> TaskResult<String> {
    let frontmatter = serde_yaml::to_string(map)
        .map_err(|error| TaskError::new("io_error", error.to_string()))?;
    Ok(format!("---\n{frontmatter}---\n\n{}\n", body.trim()))
}

fn steps_yaml(steps: &[FileStep]) -> TaskResult<serde_yaml::Value> {
    serde_yaml::to_value(steps).map_err(|error| TaskError::new("io_error", error.to_string()))
}

/// 新事项文件：状态「想法」，没有步骤。
pub(crate) fn render(title: &str, kind: &str, idea: &str, agent: &str) -> TaskResult<String> {
    let mut map = serde_yaml::Mapping::new();
    map.insert("title".into(), title.into());
    map.insert("type".into(), kind.into());
    map.insert("status".into(), IDEA.into());
    compose(&map, &skeleton(idea, agent))
}

/// `## <heading>` 一节的内容（不含标题，去掉首尾空白）；没有这一节时为 `None`。
pub(crate) fn section(body: &str, heading: &str) -> Option<String> {
    let marker = format!("## {heading}");
    let lines: Vec<&str> = body.lines().collect();
    let start = lines.iter().position(|line| line.trim() == marker)?;
    let end = lines[start + 1..]
        .iter()
        .position(|line| line.starts_with("## "))
        .map_or(lines.len(), |offset| start + 1 + offset);
    Some(lines[start + 1..end].join("\n").trim().to_owned())
}

/// 换掉 `## <heading>` 一节的内容；没有这一节就加在正文最前面。
pub(crate) fn replace_section(body: &str, heading: &str, content: &str) -> String {
    let marker = format!("## {heading}");
    let lines: Vec<&str> = body.trim().lines().collect();
    let block = format!("{marker}\n\n{}", content.trim());
    let Some(start) = lines.iter().position(|line| line.trim() == marker) else {
        return format!("{block}\n\n{}", lines.join("\n")).trim().to_owned();
    };
    let end = lines[start + 1..]
        .iter()
        .position(|line| line.starts_with("## "))
        .map_or(lines.len(), |offset| start + 1 + offset);
    let head = lines[..start].join("\n");
    let tail = lines[end..].join("\n");
    [head.trim(), block.as_str(), tail.trim()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub(crate) fn set_status(path: &Path, status: &str) -> TaskResult<()> {
    let text = read(path)?;
    fsutil::atomic_write(path, replace_status(&text, status).as_bytes())
}

/// 改 frontmatter 的一个字符串字段（空串即删掉），其余原样保留。
pub(crate) fn set_field(path: &Path, key: &str, value: &str) -> TaskResult<()> {
    let text = read(path)?;
    let mut map = mapping(path, &text)?;
    if value.is_empty() {
        map.remove(key);
    } else {
        map.insert(key.into(), value.into());
    }
    fsutil::atomic_write(path, compose(&map, body(&text))?.as_bytes())
}

/// 改写步骤和 / 或正文，其余 frontmatter 原样保留。
/// `body` 是（加载时的正文，新正文）：磁盘上的正文已被别人改过就拒绝，免得盖掉 Agent 写的记录。
pub(crate) fn save(
    path: &Path,
    steps: Option<&[FileStep]>,
    body_edit: Option<(&str, &str)>,
) -> TaskResult<()> {
    let text = read(path)?;
    let mut map = mapping(path, &text)?;
    let current = body(&text);
    let next_body = match body_edit {
        Some((base, _)) if base.trim() != current.trim() => {
            return Err(TaskError::new(
                "conflict",
                "Task file changed on disk; reload before saving",
            ))
        }
        Some((_, next)) => next,
        None => current,
    };
    if let Some(steps) = steps {
        let mut ids = std::collections::HashSet::new();
        if let Some(step) = steps.iter().find(|step| !ids.insert(step.id.as_str())) {
            return Err(TaskError::new("invalid_input", format!("Duplicate step {}", step.id)));
        }
        map.insert("steps".into(), steps_yaml(steps)?);
    }
    fsutil::atomic_write(path, compose(&map, next_body)?.as_bytes())
}

/// 记下关联的会话，和已有的合并：重开后再归档时，已被清理的旧会话仍留在列表里。
pub(crate) fn add_sessions(path: &Path, found: Vec<FileSession>) -> TaskResult<()> {
    let text = read(path)?;
    let mut map = mapping(path, &text)?;
    let mut all = sessions(&record(path)?);
    for session in found {
        match all.iter_mut().find(|item| item.agent == session.agent && item.id == session.id) {
            Some(item) => *item = session,
            None => all.push(session),
        }
    }
    let value = serde_yaml::to_value(all).map_err(|error| TaskError::new("io_error", error.to_string()))?;
    map.insert("sessions".into(), value);
    fsutil::atomic_write(path, compose(&map, body(&text))?.as_bytes())
}

/// 在正文「记录」一节末尾追加一行；没有这一节就新建。
pub(crate) fn append_note(path: &Path, note: &str) -> TaskResult<()> {
    let text = read(path)?;
    let map = mapping(path, &text)?;
    let lines: Vec<&str> = body(&text).trim_end().lines().collect();
    let next = match lines.iter().position(|line| line.trim() == "## 记录") {
        Some(start) => {
            let end = lines[start + 1..]
                .iter()
                .position(|line| line.starts_with("## "))
                .map_or(lines.len(), |offset| start + 1 + offset);
            let tail = lines[end..].join("\n");
            format!("{}\n\n- {note}\n\n{tail}", lines[..end].join("\n").trim_end())
        }
        None => format!("{}\n\n## 记录\n\n- {note}", lines.join("\n")),
    };
    fsutil::atomic_write(path, compose(&map, &next)?.as_bytes())
}

/// 开工前检查：至少一步，每步的 title / do 都填了且不是占位。
pub(crate) fn check_plan(steps: &[FileStep]) -> TaskResult<()> {
    if steps.is_empty() {
        return Err(TaskError::new("invalid_state", "No steps yet; fill `steps` first"));
    }
    let gaps: Vec<String> = steps
        .iter()
        .flat_map(|step| {
            [("title", &step.title), ("do", &step.action)]
                .into_iter()
                .filter(|(_, value)| value.trim().is_empty() || value.contains(TODO))
                .map(move |(field, _)| format!("{}.{field}", step.id))
        })
        .collect();
    if gaps.is_empty() {
        Ok(())
    } else {
        Err(TaskError::new(
            "invalid_state",
            format!("Steps are incomplete, fill these first: {}", gaps.join(", ")),
        ))
    }
}

/// 单文件任务的状态以文件为准，覆盖 `local/tasks.json` 里的同名字段；旧任务的记录没有这些取值，原样返回。
pub(crate) fn apply_status(record: &Value, live: &mut Live) {
    let (status, abandoned) = match record.get("status").and_then(Value::as_str) {
        Some(IDEA | PLANNING) => (Some("idea"), false),
        Some(RUNNING) => (Some("in_progress"), false),
        Some(DONE) => (Some("completed"), false),
        Some(ABANDONED) => (Some("completed"), true),
        _ => return,
    };
    live.status = status.map(str::to_owned);
    live.abandoned = abandoned;
}

/// 返回 `(frontmatter, body)`；要求文件以 `---\n` 开头。
pub(crate) fn split_frontmatter(content: &str) -> (Option<&str>, &str) {
    let Some(rest) = content.strip_prefix("---\n") else {
        return (None, content);
    };
    let Some(end) = rest.find("\n---") else {
        return (None, content);
    };
    let body = &rest[end + 4..];
    (Some(&rest[..end]), body.strip_prefix('\n').unwrap_or(body))
}

/// 改写或补上 frontmatter 的 `status:` 一行，其余原样保留。
fn replace_status(content: &str, status: &str) -> String {
    let line = format!("status: {status}");
    let Some(frontmatter) = split_frontmatter(content).0 else {
        return format!("---\n{line}\n---\n{content}");
    };
    // frontmatter 紧跟在开头的 `---\n` 之后。
    let start = 4;
    let end = start + frontmatter.len();
    let mut offset = start;
    for row in frontmatter.split_inclusive('\n') {
        if row.starts_with("status:") {
            let row_end = offset + row.trim_end_matches(['\n', '\r']).len();
            return format!("{}{line}{}", &content[..offset], &content[row_end..]);
        }
        offset += row.len();
    }
    format!("{}\n{line}{}", &content[..end], &content[end..])
}
