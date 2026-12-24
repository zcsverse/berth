//! `berth guide`：给 Agent 的操作说明，两层拼在一起。
//!
//! - 内置：随 CLI 发布（内置 skill `berth` 的各个文件、`plugins.md`，以及插件接口类型
//!   `plugins/berth-plugin.d.ts`），最直白的命令、格式与步骤，与 CLI 版本一致。
//! - 用户补充：`~/.berth/guides/<主题>.md`（可没有），原样附在内置之后，用来优化 Agent 行为、补充理解；
//!   与内置冲突时以内置为准。只有用户补充的文件也是一个主题。`guide.md` 补充 `berth guide`。

use std::path::PathBuf;

use clap::Parser;

use crate::Cli;

/// 内置主题里不属于 skill 的；其余来自 [`berth_tool_core::builtin::skill_files`]。
const EXTRA: &[(&str, &str)] = &[
    ("plugins", include_str!("plugins.md")),
    // 接口签名只有这一份：与插件仓库、官方插件引用的是同一个文件
    (
        "plugin-api",
        include_str!("../../../../../plugins/berth-plugin.d.ts"),
    ),
];
/// 补充默认输出、不作为主题列出的文件名。
const DEFAULT_PART: &str = "guide";

/// 全部内置主题：skill 里除入口外的每个文件，加上 [`EXTRA`]。
fn builtin() -> impl Iterator<Item = (&'static str, &'static str)> {
    berth_tool_core::builtin::skill_files()
        .filter(|(file, _)| *file != "SKILL.md")
        .filter_map(|(file, text)| Some((file.strip_suffix(".md")?, text)))
        .chain(EXTRA.iter().copied())
}

fn user_dir() -> PathBuf {
    berth_tool_core::paths::berth_home_dir().join("guides")
}

/// 用户补充（空文件当作没有）。
fn supplement(topic: &str) -> Option<(PathBuf, String)> {
    let path = user_dir().join(format!("{topic}.md"));
    let text = std::fs::read_to_string(&path).ok()?;
    let text = text.trim();
    (!text.is_empty()).then(|| (path, text.to_owned()))
}

/// 内置文本后面附上 `topic` 的用户补充。
fn with_supplement(topic: &str, builtin: &str) -> String {
    match supplement(topic) {
        Some((path, text)) => format!(
            "{}\n\n## 用户补充（{}；与上文冲突时以上文为准）\n\n{text}\n",
            builtin.trim_end(),
            path.display()
        ),
        None => builtin.to_owned(),
    }
}

/// 全部主题：(名称, 来源)。
fn topics() -> Vec<(String, &'static str)> {
    let mut names = std::fs::read_dir(user_dir())
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            name.strip_suffix(".md").map(str::to_owned)
        })
        .filter(|name| name != DEFAULT_PART)
        .collect::<Vec<_>>();
    names.extend(builtin().map(|(name, _)| name.to_owned()));
    names.sort();
    names.dedup();
    names
        .into_iter()
        .map(|name| {
            let builtin = builtin().any(|(topic, _)| topic == name);
            let source = match (builtin, supplement(&name).is_some()) {
                (true, true) => "内置 + 用户补充",
                (true, false) => "内置",
                (false, _) => "用户",
            };
            (name, source)
        })
        .collect()
}

/// 内置 skill 入口的正文（去掉 frontmatter）。
fn skill_body() -> &'static str {
    let (_, skill) = berth_tool_core::builtin::skill_files()
        .next()
        .expect("builtin skill has an entry file");
    skill
        .strip_prefix("---\n")
        .and_then(|rest| rest.split_once("\n---\n"))
        .map_or(skill, |(_, body)| body.trim_start())
}

/// `berth guide` 开头：按当前目录是否属于空间提示 Agent 怎么读写数据。
pub(crate) fn space_line() -> &'static str {
    if std::env::current_dir()
        .is_ok_and(|cwd| berth_project_core::tasks::main_project(&cwd).is_ok())
    {
        "- 本项目属于一个空间：知识库入网后全局共用，只用 `berth project . knowledge` 读写；代码仓库里旧的 `.berth/` 不再使用\n"
    } else {
        "- 本项目不属于任何空间：需要单机知识库时请用户在 Berth 里把它加进空间，不要自己创建\n"
    }
}

/// 主题列表，附在 `berth guide` 末尾。
fn topic_index() -> String {
    let mut text = format!(
        "\n## 主题\n\n`berth guide <主题>` 阅读；用户补充放在 {}/<主题>.md。\n\n",
        user_dir().display()
    );
    for (name, source) in topics() {
        text.push_str(&format!("- {name}（{source}）\n"));
    }
    text
}

/// `berth guide`：入口、待办与终端、主题列表。
pub(crate) fn overview() -> String {
    let todos = builtin().find(|(name, _)| *name == "todos").map_or("", |(_, text)| text);
    let text = with_supplement(DEFAULT_PART, &format!("{}\n{todos}", skill_body()));
    format!("{text}{}", topic_index())
}

/// `berth guide <主题>`
pub(crate) fn topic(name: &str) -> Result<String, String> {
    let builtin = builtin().find(|(topic, _)| *topic == name).map(|(_, text)| text);
    match (builtin, supplement(name)) {
        (Some(text), _) => Ok(with_supplement(name, text)),
        (None, Some((_, text))) => Ok(format!("{text}\n")),
        (None, None) => Err(format!(
            "没有主题「{name}」；可用：{}",
            topics()
                .into_iter()
                .map(|(name, _)| name)
                .collect::<Vec<_>>()
                .join("、")
        )),
    }
}

/// `berth guide --check`：用户补充里写的 `berth …` 命令当前 CLI 都能解析。返回问题行。
pub(crate) fn check() -> Vec<String> {
    let mut problems = Vec::new();
    let files = std::fs::read_dir(user_dir())
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "md"));
    for path in files {
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        for command in documented_commands(&text) {
            if let Err(error) = parse_documented(&command) {
                let reason = error.lines().next().unwrap_or_default().to_owned();
                problems.push(format!("{}: {command}\n    {reason}", path.display()));
            }
        }
    }
    problems
}

/// 说明文本里的命令：代码块中以 berth 开头的行（去掉行尾注释），以及反引号包着的 berth 命令。
pub(crate) fn documented_commands(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut fenced = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            if trimmed.starts_with("berth ") {
                let command = trimmed.split(" # ").next().unwrap_or(trimmed);
                out.push(command.trim().to_owned());
            }
            continue;
        }
        out.extend(
            line.split('`')
                .skip(1)
                .step_by(2)
                .filter(|span| span.starts_with("berth "))
                .map(str::to_owned),
        );
    }
    out
}

/// 按 shell 规则拆参数；`<占位>` 换成 `x`，管道 / 重定向之后的部分丢掉。
fn documented_argv(command: &str) -> Vec<String> {
    let mut text = String::new();
    let mut rest = command;
    while let Some(start) = rest.find('<') {
        let Some(end) = rest[start..].find('>') else {
            break;
        };
        text.push_str(&rest[..start]);
        text.push('x');
        rest = &rest[start + end + 1..];
    }
    text.push_str(rest);
    for operator in [" | ", " > ", " && "] {
        if let Some(index) = text.find(operator) {
            text.truncate(index);
        }
    }
    let mut argv = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    for ch in text.chars() {
        match (quote, ch) {
            (None, '"' | '\'') => quote = Some(ch),
            (Some(open), _) if ch == open => quote = None,
            (None, ch) if ch.is_whitespace() => {
                if !current.is_empty() {
                    argv.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(ch),
        }
    }
    if !current.is_empty() {
        argv.push(current);
    }
    argv
}

/// 一条说明里的命令能否被当前 CLI 解析。
pub(crate) fn parse_documented(command: &str) -> Result<(), String> {
    use clap::error::ErrorKind;
    let argv = crate::split_project_scope(
        documented_argv(command)
            .into_iter()
            .map(Into::into)
            .collect(),
    )
    .1
    .into_iter()
    .map(|arg| arg.to_string_lossy().into_owned())
    .collect::<Vec<_>>();
    // 正文里只提命令名（如 `berth todo`、`berth terminal send`）时允许缺子命令 / 参数；带了参数就必须完整。
    let bare = argv.iter().all(|arg| {
        arg.chars().all(|ch| ch.is_ascii_lowercase() || ch == '-') && !arg.starts_with('-')
    });
    let accept = |error: clap::Error| match error.kind() {
        ErrorKind::DisplayHelp | ErrorKind::DisplayVersion => Ok(()),
        ErrorKind::MissingSubcommand
        | ErrorKind::MissingRequiredArgument
        | ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
            if bare =>
        {
            Ok(())
        }
        _ => Err(error.to_string()),
    };
    Cli::try_parse_from(&argv).map(drop).or_else(accept)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_supplements_follow_builtin_and_add_topics() {
        let _lock = berth_tool_core::paths::TEST_ENV_LOCK
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let home = tempfile::tempdir().unwrap();
        let previous = std::env::var_os("BERTH_HOME");
        std::env::set_var("BERTH_HOME", home.path());
        let guides = home.path().join("guides");
        std::fs::create_dir_all(&guides).unwrap();
        std::fs::write(guides.join("knowledge.md"), "讨论想法时先给三个方案\n").unwrap();
        std::fs::write(
            guides.join("review.md"),
            "用 `berth project . knowledge nope`\n",
        )
        .unwrap();
        std::fs::write(guides.join("guide.md"), "").unwrap();

        let knowledge = topic("knowledge").unwrap();
        assert!(knowledge.starts_with("# 知识库"));
        assert!(knowledge.trim_end().ends_with("讨论想法时先给三个方案"));
        assert!(topic("review").unwrap().contains("knowledge nope"));
        assert!(topic("missing").is_err());
        let names = topics();
        assert_eq!(
            names,
            [
                ("devices".to_owned(), "内置"),
                ("doctor".to_owned(), "内置"),
                ("knowledge".to_owned(), "内置 + 用户补充"),
                ("office".to_owned(), "内置"),
                ("plugin-api".to_owned(), "内置"),
                ("plugins".to_owned(), "内置"),
                ("review".to_owned(), "用户"),
                ("sessions".to_owned(), "内置"),
                ("todos".to_owned(), "内置"),
            ]
        );
        assert!(topic("plugin-api")
            .unwrap()
            .contains("declare module \"berth\""));
        let overview = overview();
        assert!(overview.starts_with("# Berth\n"));
        assert!(overview.contains("## 待办") && overview.contains("- office（内置）"));
        // 空补充当作没有。
        assert_eq!(with_supplement("guide", "x"), "x");
        let problems = check();
        assert_eq!(problems.len(), 1, "{problems:?}");
        assert!(problems[0].contains("review.md"));

        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }
    }
}
