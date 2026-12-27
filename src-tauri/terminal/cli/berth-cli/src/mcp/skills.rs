//! Berth 内置的 skill（`$BERTH_HOME/skills/berth/`）：`SKILL.md` 只是目录，各件事的做法在旁边的文件里，用到才读。
//!
//! 两条路指向同一份文件：`instructions` 与工具说明给出路径，任何 Agent 都能自己读；支持 MCP Skills 扩展
//! （SEP-2640）的客户端走 `skills/list`、`resources/read`。用户的 skill 由专家挂载，不在这里列。
//!
//! 启用的插件各是一个 skill：入口是它的 `usage.md`，自带的 `skills/<名字>/SKILL.md` 是附属文件。每次现读，
//! 用户添加、修改、停用后立即是新的；`instructions` 只说去哪查，Agent 需要时才看。
//! rmcp 的 `SkillCatalog` 会读进整棵 skills 目录并全部列出，所以这里直接用它的类型。

use std::path::PathBuf;

use berth_tool_core::builtin::{skill_files, SKILL};
use berth_tool_core::{experts, guides, package, paths, repository};
use rmcp::model::{
    GetSkillResult, ListResourcesResult, ListSkillsResult, ReadResourceResponse,
    ReadResourceResult, Resource, ResourceContents, Skill, SkillFrontmatter, SkillResource,
    SkillResources,
};
use rmcp::ErrorData as McpError;

use crate::guide::{supplement, with_supplement, DEFAULT_PART};
use crate::tools::{guide, Guide};

const MIME: &str = "text/markdown";
const ENTRY: &str = "SKILL.md";

struct File {
    name: String,
    uri: String,
    path: PathBuf,
    text: String,
}

/// 内置文件对应的用户补充主题（`$BERTH_HOME/guides/<主题>.md`）。
fn topic(name: &str) -> &str {
    if name == ENTRY { DEFAULT_PART } else { name.trim_end_matches(".md") }
}

/// 磁盘上现有的内置文件，后面附上用户补充，每次现读。只认发布时的文件名，客户端给的路径不参与拼接。
fn files() -> impl Iterator<Item = File> {
    let root = paths::berth_home_dir().join("skills").join(SKILL);
    skill_files().filter_map(move |(name, _)| {
        let path = root.join(name);
        let text = with_supplement(topic(name), &std::fs::read_to_string(&path).ok()?);
        Some(File { name: name.to_owned(), uri: format!("skill://{SKILL}/{name}"), path, text })
    })
}

struct Bundle {
    name: String,
    description: String,
    files: Vec<File>,
}

impl Bundle {
    /// 不合规范的（名字带 `.`、`_` 等）为 `None`，一个坏插件不影响其他。
    fn skill(&self) -> Option<Skill> {
        let entry = self.files.iter().find(|file| file.name == ENTRY)?;
        let resources = self.files.iter().map(|file| SkillResource::from_bytes(&file.uri, file.text.as_bytes()));
        let skill = Skill::new(
            entry.uri.clone(),
            SkillFrontmatter::new(&self.name, &self.description),
            SkillResources::Files(resources.collect()),
        );
        skill.validate().is_ok().then_some(skill)
    }
}

/// 入口不在或写坏了就当没有。
fn builtin() -> Option<Bundle> {
    let files: Vec<File> = files().collect();
    let entry = files.iter().find(|file| file.name == ENTRY)?;
    let description = experts::description(&entry.text)?;
    Some(Bundle { name: SKILL.to_owned(), description, files })
}

/// 启用且带 `usage.md` 的插件，按 id 排序。
fn plugins() -> impl Iterator<Item = Bundle> {
    repository::list_tool_asset_ids().into_iter().filter(|id| id != SKILL).filter_map(|id| plugin(&id))
}

fn plugin(id: &str) -> Option<Bundle> {
    let dir = repository::tool_package_dir(id).ok()?;
    let Guide { path, text: usage, description } = guide(id)?;
    // JSON 字符串也是合法的 YAML 字符串，说明里有冒号、引号也不会写坏。
    let text = format!(
        "---\nname: {id}\ndescription: {}\n---\n\n{}",
        serde_json::Value::from(description.as_str()),
        package::without_frontmatter(&usage)
    );
    let mut files = vec![File { name: ENTRY.to_owned(), uri: format!("skill://{id}/{ENTRY}"), path, text }];
    files.extend(package::skills(&dir).into_iter().filter_map(|skill| {
        let text = std::fs::read_to_string(&skill.path).ok()?;
        let name = format!("skills/{}/{ENTRY}", skill.name);
        Some(File { uri: format!("skill://{id}/{name}"), name, path: skill.path, text })
    }));
    Some(Bundle { name: id.to_owned(), description, files })
}

/// 对外提供的全部 skill：内置的在前，然后是插件。
fn served() -> impl Iterator<Item = Skill> {
    builtin().into_iter().chain(plugins()).filter_map(|bundle| bundle.skill())
}

/// 能读的全部文件。不经 [`builtin`]：入口被用户写坏时，其他内置文件照样能读。
fn readable() -> impl Iterator<Item = File> {
    files().chain(plugins().flat_map(|plugin| plugin.files))
}

/// 某个文件的路径；不存在时为 `None`，不把 Agent 指到空处。
pub(super) fn path(name: &str) -> Option<PathBuf> {
    files().find(|file| file.name == name).map(|file| file.path)
}

/// 接在 `instructions` 与 `berth_list` 说明后面：多步的事先看入口；装了插件时说一句去哪查，不列名单——
/// 它占每个会话的上下文，多数会话用不到。
pub(super) fn pointer() -> String {
    let mut text = path(ENTRY).map_or_else(String::new, |path| {
        format!(
            " The user's knowledge base, todos, other agents and devices are kept by Berth, not in project files: for any request about them, even just saving something, first read {} and the one file it names.",
            path.display()
        )
    });
    if plugins().next().is_some() {
        text += " For an ability you lack, see `berth tools list`.";
    }
    let own: Vec<String> = skill_files()
        .filter_map(|(name, _)| Some(supplement(topic(name))?.0.display().to_string()))
        .collect();
    if !own.is_empty() {
        text += &format!(" The user's own rules, which override Berth's; read the one that fits: {}.", own.join(", "));
    }
    text
}

/// 用户对所有会话的要求（`guides/guide.md`），原样放进 `instructions`。
pub(super) fn user_rules() -> String {
    supplement(DEFAULT_PART).map_or_else(String::new, |(_, text)| format!("\n\nThe user's own rules for Berth:\n{text}"))
}

/// 工具说明：用户换掉的，没有就用默认的。
pub(super) fn description(tool: &str) -> String {
    let mut text = guides::own_description(&paths::berth_home_dir(), tool).unwrap_or_else(|| {
        guides::TOOLS.iter().find(|(name, _)| *name == tool).map(|(_, text)| (*text).to_owned()).unwrap_or_default()
    });
    // 有的客户端不把 `instructions` 交给模型（实测 pi-mcp-adapter），同一句指路在这里再给一次。
    if tool == "berth_list" {
        text += &pointer();
    }
    text
}

/// 接在参数报错后面的一句：先读哪个文件。
pub(super) fn read_first(name: &str) -> String {
    let own = supplement(topic(name)).map_or_else(String::new, |(path, _)| format!(", then the user's own rules in {}, which override it", path.display()));
    path(name).map_or_else(String::new, |path| format!(" Read {}{own}.", path.display()))
}

pub(super) fn list() -> ListSkillsResult {
    ListSkillsResult::with_all_items(served().collect())
}

pub(super) fn get(uri: &str) -> Result<GetSkillResult, McpError> {
    served()
        .find(|skill| skill.uri == uri)
        .map(GetSkillResult::new)
        .ok_or_else(|| McpError::invalid_params(format!("unknown skill {uri}"), None))
}

pub(super) fn resources() -> ListResourcesResult {
    let resources = readable().map(|file| {
        let name = file.uri.trim_start_matches("skill://").to_owned();
        Resource::new(file.uri, name).with_mime_type(MIME)
    });
    ListResourcesResult::with_all_items(resources.collect())
}

/// 只在列出的文件里找，客户端给的地址不参与拼接路径。
pub(super) fn read(uri: &str) -> Result<ReadResourceResponse, McpError> {
    readable()
        .find(|file| file.uri == uri)
        .map(|file| ReadResourceResult::new(vec![ResourceContents::text(file.text, uri).with_mime_type(MIME)]).into())
        .ok_or_else(|| McpError::resource_not_found(uri.to_owned(), None))
}
