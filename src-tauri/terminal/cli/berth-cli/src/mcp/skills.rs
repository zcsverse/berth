//! Berth 内置的 skill（`$BERTH_HOME/skills/berth/`）：`SKILL.md` 只是目录，各件事的做法在旁边的文件里，用到才读。
//!
//! 两条路指向同一份文件：`instructions` 与工具说明给出路径，任何 Agent 都能自己读；支持 MCP Skills 扩展
//! （SEP-2640）的客户端走 `skills/list`、`resources/read`。只列内置的——用户的 skill 由专家挂载。
//! rmcp 的 `SkillCatalog` 会读进整棵 skills 目录并全部列出，所以这里直接用它的类型。

use std::path::PathBuf;

use berth_tool_core::builtin::{skill_files, SKILL};
use rmcp::model::{
    GetSkillResult, ListResourcesResult, ListSkillsResult, ReadResourceResponse,
    ReadResourceResult, Resource, ResourceContents, Skill, SkillFrontmatter, SkillResource,
    SkillResources,
};
use rmcp::ErrorData as McpError;

const MIME: &str = "text/markdown";
const ENTRY: &str = "SKILL.md";

struct File {
    name: &'static str,
    uri: String,
    path: PathBuf,
    text: String,
}

/// 磁盘上现有的内置文件，每次现读：用户可以改内容。只认发布时的文件名，客户端给的路径不参与拼接。
fn files() -> impl Iterator<Item = File> {
    let root = berth_tool_core::paths::berth_home_dir().join("skills").join(SKILL);
    skill_files().filter_map(move |(name, _)| {
        let path = root.join(name);
        let text = std::fs::read_to_string(&path).ok()?;
        Some(File { name, uri: format!("skill://{SKILL}/{name}"), path, text })
    })
}

/// 某个文件的路径；不存在时为 `None`，不把 Agent 指到空处。
pub(super) fn path(name: &str) -> Option<PathBuf> {
    files().find(|file| file.name == name).map(|file| file.path)
}

/// 接在 `instructions` 与 `berth_list` 说明后面的一句：多步的事先看入口。
pub(super) fn pointer() -> String {
    path(ENTRY).map_or_else(String::new, |path| {
        format!(
            " The user's knowledge base, todos, other agents and other devices are kept by Berth, not in project files. For any request about them, even just saving something there, read {} first, then the one file it names.",
            path.display()
        )
    })
}

/// 接在工具说明后面的一句：用之前读哪个文件。
pub(super) fn read_first(name: &str) -> String {
    path(name).map_or_else(String::new, |path| format!(" Read {} first.", path.display()))
}

/// 只有一个 skill；入口不在或写坏了就当没有。
fn skill() -> Option<Skill> {
    let files: Vec<File> = files().collect();
    let entry = files.iter().find(|file| file.name == ENTRY)?;
    let description = berth_tool_core::experts::description(&entry.text)?;
    let resources = files.iter().map(|file| SkillResource::from_bytes(&file.uri, file.text.as_bytes()));
    Some(Skill::new(
        entry.uri.clone(),
        SkillFrontmatter::new(SKILL, description),
        SkillResources::Files(resources.collect()),
    ))
}

pub(super) fn list() -> ListSkillsResult {
    ListSkillsResult::with_all_items(skill().into_iter().collect())
}

pub(super) fn get(uri: &str) -> Result<GetSkillResult, McpError> {
    skill()
        .filter(|skill| skill.uri == uri)
        .map(GetSkillResult::new)
        .ok_or_else(|| McpError::invalid_params(format!("unknown skill {uri}"), None))
}

pub(super) fn resources() -> ListResourcesResult {
    let resources = files().map(|file| Resource::new(file.uri, format!("{SKILL}/{}", file.name)).with_mime_type(MIME));
    ListResourcesResult::with_all_items(resources.collect())
}

pub(super) fn read(uri: &str) -> Result<ReadResourceResponse, McpError> {
    files()
        .find(|file| file.uri == uri)
        .map(|file| ReadResourceResult::new(vec![ResourceContents::text(file.text, uri).with_mime_type(MIME)]).into())
        .ok_or_else(|| McpError::resource_not_found(uri.to_owned(), None))
}
