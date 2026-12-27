//! 组网共用的专家、提示词、Skill、MCP 与用户对 Berth 说明的补充（`guides/`）：Hub 是唯一正本，`$BERTH_HOME` 下的文件是它的缓存。
//!
//! [`sync`] 逐条对齐：
//! - Hub 上更新了就换成 Hub 的；删了就跟着删。
//! - 管理设备上改了、加了、删了文件（界面、编辑器、Agent 都一样），传到 Hub。
//! - 普通设备改了共享的会换回 Hub 的；自己另加的留在本机。
//! - 本机和 Hub 都改过时以 Hub 为准。凡是被换掉、删掉的本机内容，先移到 `backups/hub/<时间>/`。
//!
//! 对应到哪一版记在 `state/hub-assets.json`，跟着 `$BERTH_HOME` 走；换了守望节点就作废重新对应。
//! 随程序内置的（`berth_tool_core::builtin`）跟着程序更新，不在此列。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use berth_mesh::protocol::{SyncItemHeader, SyncKind, CHUNKED_KEY, MAX_SYNC_BODY_BYTES};
use berth_mesh::{HubSyncClientError, HubSyncEngine, HubSyncWriteResult, MeshError};
use berth_tool_core::builtin;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

/// 一个 Skill 解开后最多这么大：远大于上传上限的不读进内存。
const MAX_RAW_BYTES: u64 = 64 * 1024 * 1024;
/// 小于它的纯文本 Skill 按文件逐个存，更大或含二进制的打包。
const MAX_PLAIN_BYTES: usize = 1024 * 1024;
/// 同时下载或上传几条。
const CONCURRENCY: usize = 8;
/// 超过它的算大条目：慢线路上会和终端抢带宽，所以小的先走，大的一次只传一条，改完停笔一会儿才传。
/// 守望节点支持的话分块传。
const LARGE_BYTES: u64 = 1024 * 1024;
const LARGE_SETTLED: Duration = Duration::from_secs(60);
/// 大条目没传成（多半是线路慢、超时）要整条重来，等待从 1 分钟起翻倍，最长 15 分钟。
const LARGE_RETRY_MIN: Duration = Duration::from_secs(60);
const LARGE_RETRY_MAX: Duration = Duration::from_secs(15 * 60);

/// 顺序就是同步顺序：专家引用其他几类，放最后。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum Kind {
    Prompt,
    Guide,
    Skill,
    Mcp,
    Expert,
}

const KINDS: [Kind; 5] = [Kind::Prompt, Kind::Guide, Kind::Skill, Kind::Mcp, Kind::Expert];

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Prompt => "prompt",
            Self::Guide => "guide",
            Self::Skill => "skill",
            Self::Mcp => "mcp",
            Self::Expert => "expert",
        }
    }

    fn sync_kind(self) -> SyncKind {
        match self {
            Self::Expert => SyncKind::Expert,
            other => SyncKind::Custom(other.name().into()),
        }
    }

    fn dir(self) -> &'static str {
        match self {
            Self::Prompt => "prompts",
            Self::Guide => "guides",
            Self::Skill => "skills",
            Self::Mcp => "mcp",
            Self::Expert => "experts",
        }
    }

    /// 条目的主文件扩展名；Skill 是目录，没有。
    fn extension(self) -> Option<&'static str> {
        match self {
            Self::Prompt | Self::Guide => Some("md"),
            Self::Skill => None,
            Self::Mcp | Self::Expert => Some("json"),
        }
    }
}

/// 放共享资产的各个目录。
pub(crate) fn dirs(home: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    KINDS.into_iter().map(|kind| home.join(kind.dir()))
}

/// 这类同步条目是否归这里管。
pub fn handles(kind: &SyncKind) -> bool {
    KINDS.iter().any(|own| own.sync_kind() == *kind)
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct Key {
    kind: Kind,
    id: String,
}

impl Key {
    fn new(kind: Kind, id: &str) -> Self {
        Self { kind, id: id.to_owned() }
    }

    fn label(&self) -> String {
        format!("{}/{}", self.kind.name(), self.id)
    }

    /// 主文件（Skill 为目录）。
    fn path(&self, home: &Path) -> PathBuf {
        let dir = home.join(self.kind.dir());
        match self.kind.extension() {
            Some(extension) => dir.join(format!("{}.{extension}", self.id)),
            None => dir.join(&self.id),
        }
    }

    /// 附带的文件目录：Skill 自己、MCP 的同名脚本目录。
    fn folder(&self, home: &Path) -> Option<PathBuf> {
        matches!(self.kind, Kind::Skill | Kind::Mcp)
            .then(|| home.join(self.kind.dir()).join(&self.id))
    }
}

pub(crate) type Files = BTreeMap<String, Vec<u8>>;

/// 本机服务商编号 → Hub 上的 id（还没上 Hub 的为 `None`）。专家的默认运行配置按编号引用服务商，
/// 编号各设备不同，所以 Hub 上存 id，写到本机时换回编号。
pub type Providers = BTreeMap<i64, Option<String>>;

fn runtime_provider(config: &mut Value) -> Option<&mut Value> {
    config.get_mut("runtime")?.get_mut("provider").filter(|provider| !provider.is_null())
}

/// 引用的服务商已经不在的，去掉这一项。
fn drop_provider(config: &mut Value) {
    if let Some(runtime) = config.get_mut("runtime").and_then(Value::as_object_mut) {
        runtime.remove("provider");
    }
}

fn expert_to_hub(mut config: Value, providers: &Providers) -> Result<Value, String> {
    let Some(provider) = runtime_provider(&mut config) else { return Ok(config) };
    match provider.as_i64().and_then(|id| providers.get(&id)) {
        Some(Some(hub_id)) => *provider = json!(hub_id),
        Some(None) => return Err("its model provider is not on the Hub yet".into()),
        None => drop_provider(&mut config),
    }
    Ok(config)
}

/// `exists`：这个服务商在 Hub 上还有没有。
fn expert_to_local(
    mut config: Value,
    providers: &Providers,
    exists: impl Fn(&str) -> bool,
) -> Result<Value, String> {
    let Some(provider) = runtime_provider(&mut config) else { return Ok(config) };
    let hub_id = provider.as_str().unwrap_or_default().to_owned();
    match providers.iter().find(|(_, link)| link.as_deref() == Some(&hub_id)) {
        Some((id, _)) => *provider = json!(id),
        None if exists(&hub_id) => return Err("its model provider has not arrived yet".into()),
        None => drop_provider(&mut config),
    }
    Ok(config)
}

/// 一条资产的内容，与它在本机、在 Hub 上怎么存无关。
#[derive(Debug, Clone, PartialEq)]
enum Content {
    Prompt(String),
    Skill(Files),
    Mcp(Value, Files),
    Expert(Value),
}

impl Content {
    fn read(home: &Path, key: &Key, providers: &Providers) -> Result<Self, String> {
        let text = || {
            fs::read_to_string(key.path(home)).map_err(|error| format!("cannot read: {error}"))
        };
        let json = || {
            serde_json::from_str::<Value>(&text()?).map_err(|error| format!("invalid JSON: {error}"))
        };
        let files = || match key.folder(home).filter(|dir| dir.is_dir()) {
            Some(dir) => read_files(&dir, key.kind == Kind::Mcp),
            None => Ok(Files::new()),
        };
        Ok(match key.kind {
            Kind::Prompt | Kind::Guide => Self::Prompt(text()?),
            Kind::Skill => Self::Skill(files()?),
            Kind::Mcp => Self::Mcp(portable(json()?, home), files()?),
            Kind::Expert => Self::Expert(expert_to_hub(json()?, providers)?),
        })
    }

    /// `files` 是正文里的文件（[`decode_files`]），只有 Skill 与 MCP 有。
    fn from_body(kind: Kind, body: &Value, files: Files) -> Result<Self, String> {
        let config = || {
            body.get("config")
                .filter(|config| config.is_object())
                .cloned()
                .ok_or_else(|| "the Hub copy has no config".to_owned())
        };
        Ok(match kind {
            Kind::Prompt | Kind::Guide => Self::Prompt(
                body["markdown"].as_str().ok_or("the Hub copy has no text")?.to_owned(),
            ),
            Kind::Skill => Self::Skill(files),
            Kind::Mcp => Self::Mcp(config()?, files),
            Kind::Expert => Self::Expert(config()?),
        })
    }

    async fn body(self, engine: &HubSyncEngine) -> Result<Value, Problem> {
        let body = match self {
            Self::Prompt(text) => json!({ "markdown": text }),
            Self::Skill(files) => Value::Object(encode_files(engine, files).await?),
            Self::Mcp(config, files) => {
                let mut body = encode_files(engine, files).await?;
                body.insert("config".into(), config);
                Value::Object(body)
            }
            Self::Expert(config) => json!({ "config": config, "promptName": config["prompt"] }),
        };
        // 请求里还有 meta 与外层字段，留 64 KB。
        let size = body.to_string().len();
        if size > MAX_SYNC_BODY_BYTES - 64 * 1024 {
            return Err(Problem::settled(format!("too large to share: {} KB packed", size / 1024)));
        }
        Ok(body)
    }

    fn meta(&self, id: &str) -> Value {
        let mut meta = json!({ "name": id, "contentHash": self.hash() });
        // 下载的一方据此先取小的。
        if let Self::Skill(files) | Self::Mcp(_, files) = self {
            meta["sizeBytes"] = json!(files.values().map(Vec::len).sum::<usize>());
        }
        match self {
            Self::Prompt(text) => meta["sizeBytes"] = json!(text.len()),
            Self::Skill(files) => {
                meta["fileCount"] = json!(files.len());
                meta["description"] = json!(files
                    .get("SKILL.md")
                    .and_then(|bytes| std::str::from_utf8(bytes).ok())
                    .and_then(skill_description));
            }
            Self::Mcp(_, files) => meta["fileCount"] = json!(files.len()),
            Self::Expert(config) => {
                if let Some(name) = config["name"].as_str().filter(|name| !name.trim().is_empty()) {
                    meta["name"] = json!(name);
                }
                meta["prompt"] = config["prompt"].clone();
                meta["skills"] = config["skills"].clone();
            }
        }
        meta
    }

    fn hash(&self) -> String {
        let mut hasher = Sha256::new();
        let mut config = |value: &Value| {
            hasher.update(value.to_string());
            hasher.update([0]);
        };
        match self {
            Self::Prompt(text) => hasher.update(text),
            Self::Expert(value) => config(value),
            Self::Skill(files) => hash_files(&mut hasher, files),
            Self::Mcp(value, files) => {
                config(value);
                hash_files(&mut hasher, files);
            }
        }
        format!("{:x}", hasher.finalize())[..16].to_owned()
    }

    /// 写到 `home` 下。附带文件先写、主文件最后写：配置出现时它引用的脚本已经在了。
    /// 目录里没有收录的文件（被忽略的、运行产物）不动。
    fn write(&self, home: &Path, key: &Key) -> Result<(), String> {
        let pretty = |value: &Value| {
            serde_json::to_vec_pretty(value).map_err(|error| error.to_string())
        };
        match self {
            Self::Prompt(text) => write_file(&key.path(home), text.as_bytes()),
            Self::Expert(value) => write_file(&key.path(home), &pretty(value)?),
            Self::Skill(files) => write_files(&key.path(home), false, files),
            Self::Mcp(value, files) => {
                let folder = home.join(key.kind.dir()).join(&key.id);
                if !files.is_empty() || folder.is_dir() {
                    write_files(&folder, true, files)?;
                }
                write_file(&key.path(home), &pretty(value)?)
            }
        }
    }
}

pub(crate) fn hash_files(hasher: &mut Sha256, files: &Files) {
    for (relative, bytes) in files {
        hasher.update(relative);
        hasher.update([0]);
        hasher.update(bytes);
        hasher.update([0]);
    }
}

fn skill_description(skill_md: &str) -> Option<String> {
    let rest = skill_md.trim_start().strip_prefix("---")?;
    let front = &rest[..rest.find("\n---")?];
    front
        .lines()
        .find_map(|line| line.trim().strip_prefix("description:"))
        .map(|text| text.trim().trim_matches(['"', '\'']).trim().chars().take(160).collect())
        .filter(|text: &String| !text.is_empty())
}

/// MCP 配置里的本机路径换成占位符，换台设备也能用（启动时由 `berth-plugin-api` 展开）。
fn portable(value: Value, home: &Path) -> Value {
    let user = dirs::home_dir().unwrap_or_default();
    fn replace(value: Value, roots: &[(String, &str)]) -> Value {
        match value {
            Value::Object(map) => {
                map.into_iter().map(|(key, item)| (key, replace(item, roots))).collect()
            }
            Value::Array(items) => items.into_iter().map(|item| replace(item, roots)).collect(),
            Value::String(text) => roots
                .iter()
                .fold(text, |text, (root, name)| text.replace(root, name))
                .into(),
            other => other,
        }
    }
    let root = |path: &Path| format!("{}{}", path.display(), std::path::MAIN_SEPARATOR);
    // `$BERTH_HOME` 通常在用户目录下，先换它。
    let mut roots = vec![(root(home), "${BERTH_HOME}/")];
    if user.parent().is_some() {
        roots.push((root(&user), "${HOME}/"));
    }
    replace(value, &roots)
}

/// 目录里归同步管的文件：不含隔离环境、凭据与运行产物，遵守目录自带的 `.gitignore`
/// （Skill 用它排除登录状态、个人数据）；不跟软链接。`skip_logs`：MCP 脚本目录里的调用日志一直在变，不收。
pub(crate) fn list_files(dir: &Path, skip_logs: bool) -> Result<BTreeMap<String, PathBuf>, String> {
    const SKIPPED: [&str; 7] =
        [".git", "node_modules", "__pycache__", ".venv", "venv", ".env", ".DS_Store"];
    let mut files = BTreeMap::new();
    let walk = ignore::WalkBuilder::new(dir)
        .standard_filters(false)
        .git_ignore(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| !SKIPPED.iter().any(|name| entry.file_name() == *name))
        .build();
    for entry in walk {
        let entry = entry.map_err(|error| error.to_string())?;
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy();
        let log = [".jsonl", ".log"].iter().any(|suffix| name.ends_with(suffix));
        if name.ends_with(".pyc") || name.ends_with(TEMPORARY) || (skip_logs && log) {
            continue;
        }
        let relative = entry.path().strip_prefix(dir).map_err(|error| error.to_string())?;
        let relative = relative
            .to_str()
            .ok_or_else(|| format!("file name is not UTF-8: {}", relative.display()))?
            .replace('\\', "/");
        files.insert(relative, entry.into_path());
    }
    Ok(files)
}

pub(crate) fn read_files(dir: &Path, skip_logs: bool) -> Result<Files, String> {
    let paths = list_files(dir, skip_logs)?;
    let size = |path: &PathBuf| path.metadata().map_or(0, |meta| meta.len());
    let total: u64 = paths.values().map(size).sum();
    if total > MAX_RAW_BYTES {
        return Err(format!("too large to share: {} MB", total / 1024 / 1024));
    }
    paths
        .into_iter()
        .map(|(relative, path)| {
            let bytes = fs::read(&path).map_err(|error| format!("{relative}: {error}"))?;
            Ok((relative, bytes))
        })
        .collect()
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    crate::rt::spawn_blocking(work).await.map_err(|error| error.to_string())?
}

/// 目录的内容 → 条目正文。大的分块（`chunked`），只传守望节点上没有的块；守望节点是旧版时整条放在正文里。
pub(crate) async fn encode_files(engine: &HubSyncEngine, files: Files) -> Result<Map<String, Value>, Problem> {
    let size: usize = files.values().map(Vec::len).sum();
    if size as u64 > LARGE_BYTES && engine.status().chunks {
        // 不压缩：压缩后改一个字节，后面全都不一样了，块就没法复用。
        let packed = blocking(move || pack(&files, Vec::new())).await.map_err(Problem::settled)?;
        return match engine.upload_chunks(packed).await? {
            Some(Value::Object(body)) => Ok(body),
            _ => Err(Problem::retry("the Hub no longer stores large items")),
        };
    }
    blocking(move || encode_inline(&files)).await.map_err(Problem::settled)
}

/// 条目正文 → 目录的内容。`local` 是本机这个目录：里面已有的块不用下载。
pub(crate) async fn decode_files(engine: &HubSyncEngine, body: &Value, local: &Path) -> Result<Files, Problem> {
    if body.get(CHUNKED_KEY).is_none() {
        return decode_inline(body).map_err(Problem::retry);
    }
    let dir = local.to_owned();
    let seed = blocking(move || pack(&read_files(&dir, false)?, Vec::new())).await.unwrap_or_default();
    let packed = engine.download_chunks(body, seed).await?.unwrap_or_default();
    blocking(move || unpack(packed.as_slice()).and_then(safe_paths)).await.map_err(Problem::retry)
}

fn pack<W: Write>(files: &Files, writer: W) -> Result<W, String> {
    let mut archive = tar::Builder::new(writer);
    let mut append = |relative: &String, bytes: &Vec<u8>| {
        let mut header = tar::Header::new_gnu();
        header.set_size(bytes.len() as u64);
        header.set_mode(0o644);
        header.set_mtime(0);
        archive.append_data(&mut header, relative, bytes.as_slice())
    };
    for (relative, bytes) in files {
        append(relative, bytes).map_err(|error| format!("cannot pack {relative}: {error}"))?;
    }
    archive.into_inner().map_err(|error| format!("cannot pack: {error}"))
}

fn unpack(reader: impl Read) -> Result<Files, String> {
    let unpack = || -> std::io::Result<Files> {
        let mut files = Files::new();
        for entry in tar::Archive::new(reader).entries()? {
            let mut entry = entry?;
            if !entry.header().entry_type().is_file() {
                return Err(std::io::Error::other("the package contains a link"));
            }
            let relative = entry.path()?.to_string_lossy().into_owned();
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes)?;
            files.insert(relative, bytes);
        }
        Ok(files)
    };
    unpack().map_err(|error| format!("the Hub copy is damaged: {error}"))
}

/// 纯文本的小目录存成 `files`（旧版 Berth 也认识），其余打包成 `archive`（tar.gz 的 base64）。
fn encode_inline(files: &Files) -> Result<Map<String, Value>, String> {
    let mut body = Map::new();
    let total: usize = files.values().map(Vec::len).sum();
    let plain: Option<Map<String, Value>> = (total <= MAX_PLAIN_BYTES)
        .then(|| {
            files
                .iter()
                .map(|(relative, bytes)| {
                    let text = std::str::from_utf8(bytes).ok().filter(|text| !text.contains('\0'))?;
                    Some((relative.clone(), text.into()))
                })
                .collect()
        })
        .flatten();
    if let Some(plain) = plain {
        body.insert("files".into(), plain.into());
        return Ok(body);
    }
    let encoder = flate2::GzBuilder::new().write(Vec::new(), flate2::Compression::best());
    let bytes = pack(files, encoder)?.finish().map_err(|error| format!("cannot pack: {error}"))?;
    body.insert("archive".into(), STANDARD.encode(bytes).into());
    Ok(body)
}

fn decode_inline(body: &Value) -> Result<Files, String> {
    let mut files = Files::new();
    if let Some(archive) = body["archive"].as_str() {
        let bytes = STANDARD.decode(archive).map_err(|error| error.to_string())?;
        let reader = flate2::read::GzDecoder::new(bytes.as_slice()).take(2 * MAX_RAW_BYTES);
        files = unpack(reader)?;
    } else {
        for (relative, text) in body["files"].as_object().ok_or("the Hub copy has no files")? {
            let text = text.as_str().ok_or("the Hub copy has an invalid file")?;
            files.insert(relative.clone(), text.as_bytes().to_vec());
        }
    }
    safe_paths(files)
}

/// 内容来自网络：只收目录内的普通相对路径。
fn safe_paths(files: Files) -> Result<Files, String> {
    let safe = |relative: &String| {
        !relative.is_empty()
            && !relative.contains(['\\', '\0'])
            && Path::new(relative).components().all(|part| matches!(part, Component::Normal(_)))
    };
    match files.keys().find(|relative| !safe(relative)) {
        Some(unsafe_path) => Err(format!("the Hub copy has an unsafe path: {unsafe_path}")),
        None => Ok(files),
    }
}

pub(crate) const TEMPORARY: &str = ".berth-hub-tmp";

pub(crate) fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let write = || -> std::io::Result<()> {
        if fs::read(path).is_ok_and(|current| current == bytes) {
            return Ok(());
        }
        let parent = path.parent().unwrap_or(Path::new("."));
        fs::create_dir_all(parent)?;
        let mut name = path.file_name().unwrap_or_default().to_owned();
        name.push(TEMPORARY);
        let temporary = path.with_file_name(name);
        let mut file = fs::File::create(&temporary)?;
        file.write_all(bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // 同步的内容不带权限位；脚本与程序要能直接运行。
            let program = bytes.starts_with(b"#!") || bytes.starts_with(b"\x7fELF");
            let mode = if program { 0o755 } else { 0o644 };
            file.set_permissions(fs::Permissions::from_mode(mode))?;
        }
        file.sync_all()?;
        fs::rename(&temporary, path)
    };
    write().map_err(|error| format!("{}: {error}", path.display()))
}

pub(crate) fn write_files(dir: &Path, skip_logs: bool, files: &Files) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|error| format!("{}: {error}", dir.display()))?;
    let stale = list_files(dir, skip_logs)?.into_iter().filter(|(relative, _)| !files.contains_key(relative));
    for (_, path) in stale {
        fs::remove_file(&path).map_err(|error| format!("{}: {error}", path.display()))?;
        // 空出来的目录顺手删掉；不空时删不掉，正好留下。
        for parent in path.ancestors().skip(1).take_while(|parent| *parent != dir) {
            if fs::remove_dir(parent).is_err() {
                break;
            }
        }
    }
    for (relative, bytes) in files {
        let path = dir.join(relative);
        // 目录里的软链接指向别处，不能顺着它写出去。
        if path.ancestors().take_while(|part| *part != dir).any(Path::is_symlink) {
            return Err(format!("{relative} is a link on this device"));
        }
        write_file(&path, bytes)?;
    }
    Ok(())
}

/// 本机某条目当前的样子。
#[derive(Debug, Clone)]
struct Local {
    /// 文件的路径、大小与修改时间合成的指纹，没变就不用重读内容。
    stamp: String,
    size: u64,
    modified: Option<SystemTime>,
}

impl Local {
    /// 大条目刚改过：可能还在改，先不传。
    fn unsettled(&self) -> bool {
        self.size > LARGE_BYTES
            && self.modified.and_then(|at| at.elapsed().ok()).is_some_and(|quiet| quiet < LARGE_SETTLED)
    }
}

fn look(home: &Path, key: &Key) -> Result<Local, String> {
    let mut hasher = Sha256::new();
    let (mut size, mut latest) = (0, None);
    let mut add = |path: &Path| {
        let meta = path.metadata().map_err(|error| format!("{}: {error}", path.display()))?;
        let modified = meta.modified().ok();
        size += meta.len();
        latest = latest.max(modified);
        let modified = modified.and_then(|time| time.duration_since(UNIX_EPOCH).ok());
        let line = format!("{}\0{}\0{:?}\0", path.display(), meta.len(), modified);
        hasher.update(line);
        Ok::<_, String>(())
    };
    if key.kind.extension().is_some() {
        add(&key.path(home))?;
    }
    if let Some(folder) = key.folder(home).filter(|folder| folder.is_dir()) {
        for path in list_files(&folder, key.kind == Kind::Mcp)?.values() {
            add(path)?;
        }
    }
    let stamp = format!("{:x}", hasher.finalize())[..16].to_owned();
    Ok(Local { stamp, size, modified: latest })
}

/// 本机现有的条目。软链接由用户自己管，内置的跟着程序走，都不算。
fn scan(home: &Path) -> BTreeMap<Key, Result<Local, String>> {
    let mut found = BTreeMap::new();
    for kind in KINDS {
        for entry in fs::read_dir(home.join(kind.dir())).into_iter().flatten().flatten() {
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else { continue };
            let name = match kind.extension() {
                Some(extension) if file_type.is_file() => {
                    path.extension().filter(|have| *have == extension).and(path.file_stem())
                }
                None if file_type.is_dir() => path.file_name(),
                _ => None,
            };
            let Some(id) = name.and_then(|name| name.to_str()).filter(|id| shareable(kind, id)) else {
                continue;
            };
            let key = Key::new(kind, id);
            let local = look(home, &key);
            found.insert(key, local);
        }
    }
    found
}

fn shareable(kind: Kind, id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && !id.contains(['/', '\\', '\0'])
        && !builtin::owns(kind.dir(), id)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Mark {
    /// 本机这份来自 Hub 上的哪一版。
    revision: u64,
    /// 当时本机内容的指纹；现在的对不上就是本机改过。
    hash: String,
    stamp: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Record {
    /// 来自哪个守望节点（`HubSyncEngine::hub_identity`）。
    hub: String,
    /// `<类型>/<id>` → 对应关系。
    items: BTreeMap<String, Mark>,
}

fn record_path(home: &Path) -> PathBuf {
    home.join("state").join("hub-assets.json")
}

fn load_record(home: &Path) -> Option<Record> {
    serde_json::from_slice(&fs::read(record_path(home)).ok()?).ok()
}

/// 没同步成的条目：原因与当时的样子。`settled` 的（太大、Hub 不收）等文件变了再试，其余每轮都试。
#[derive(Debug, Clone)]
pub(crate) struct Problem {
    pub(crate) reason: String,
    stamp: Option<String>,
    pub(crate) settled: bool,
    /// 当时守望节点能不能存分块的大条目：升级后原先太大的可以再试。
    chunks: bool,
    /// 大条目连着几次没传成，以及到什么时候才再试。
    failures: u32,
    wait_until: Option<Instant>,
}

impl Problem {
    fn retry(reason: impl ToString) -> Self {
        Self { reason: reason.to_string(), stamp: None, settled: false, chunks: false, failures: 0, wait_until: None }
    }

    pub(crate) fn settled(reason: impl ToString) -> Self {
        Self { settled: true, ..Self::retry(reason) }
    }

    fn waiting(&self) -> bool {
        self.wait_until.is_some_and(|until| Instant::now() < until)
    }

    /// 又没传成一次：记下多久后再试。
    fn back_off(&mut self, known: Option<&Self>) {
        self.failures = known.map_or(0, |known| known.failures) + 1;
        let delay = LARGE_RETRY_MIN * 2u32.pow((self.failures - 1).min(8));
        self.wait_until = Some(Instant::now() + delay.min(LARGE_RETRY_MAX));
    }
}

impl From<HubSyncClientError> for Problem {
    fn from(error: HubSyncClientError) -> Self {
        match error {
            HubSyncClientError::Mesh(MeshError::Rejected(reason)) => Self::settled(reason),
            other => Self::retry(other),
        }
    }
}

static PROBLEMS: LazyLock<Mutex<HashMap<(PathBuf, Key), Problem>>> = LazyLock::new(Default::default);

fn problems() -> MutexGuard<'static, HashMap<(PathBuf, Key), Problem>> {
    PROBLEMS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// 一轮 [`sync`] 的结果。
#[derive(Debug, Default)]
pub struct Outcome {
    /// 本机文件有变化。
    pub changed: bool,
    /// 传到 Hub 的（含删除）。
    pub published: Vec<String>,
    /// 被 Hub 的内容换掉或删掉的本机内容移到了这些位置。
    pub backups: Vec<PathBuf>,
    /// 还有大条目没轮到：先看一遍有没有新的小改动，再传下一条。
    pub more: bool,
}

/// 单条对齐后的结果；`mark` 为 `None` 表示本机不再有对应关系。
#[derive(Default)]
struct Step {
    mark: Option<Mark>,
    changed: bool,
    published: bool,
    backup: Option<PathBuf>,
}

struct Pass<'a> {
    home: &'a Path,
    providers: &'a Providers,
    engine: &'a HubSyncEngine,
    can_configure: bool,
    /// 首次与这个守望节点对应：Hub 上有删除记录的，本机那份是旧的，不能传回去。
    first: bool,
    /// Hub 上在用的专家引用的提示词：有删除记录也要保住，否则专家没法启动。
    needed_prompts: BTreeSet<String>,
    /// 这几类少掉的条目是用户删的：目录还在，且不是一下子全没了（那更像目录丢失，从 Hub 补回来）。
    deletable: BTreeSet<Kind>,
    backups: PathBuf,
}

/// 对齐一次。离线、撤权时什么都不做，继续用缓存；退网后全部改归本机自管。
pub async fn sync(
    home: &Path,
    engine: &HubSyncEngine,
    providers: &Providers,
) -> Result<Outcome, String> {
    static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _running = RUNNING.lock().await;

    let previous = load_record(home);
    let Some(hub) = engine.hub_identity().map_err(|error| error.to_string())? else {
        if previous.is_some() {
            fs::remove_file(record_path(home)).map_err(|error| error.to_string())?;
        }
        return Ok(Outcome::default());
    };
    let status = engine.status();
    if !status.configured || !status.online {
        return Ok(Outcome::default());
    }
    let first = previous.as_ref().is_none_or(|record| record.hub != hub);
    let mut record = previous.filter(|_| !first).unwrap_or_default();
    record.hub = hub;

    let target = home.to_owned();
    let local = crate::rt::spawn_blocking(move || scan(&target))
        .await
        .map_err(|error| error.to_string())?;
    let mut keys: BTreeSet<Key> = local.keys().cloned().collect();
    keys.extend(record.items.keys().filter_map(|label| parse(label)));
    let mut needed_prompts = BTreeSet::new();
    for kind in KINDS {
        for header in engine.list_catalog(Some(kind.sync_kind())) {
            if kind == Kind::Expert {
                needed_prompts.extend(header.meta["prompt"].as_str().map(str::to_owned));
            }
            if shareable(kind, &header.id) {
                keys.insert(Key::new(kind, &header.id));
            }
        }
    }
    let deletable = |kind: &Kind| {
        let mut marked = record.items.keys().filter_map(|label| parse(label)).filter(|k| k.kind == *kind);
        let count = marked.clone().count();
        home.join(kind.dir()).is_dir() && (count == 1 || marked.any(|key| local.contains_key(&key)))
    };
    let pass = Pass {
        home,
        providers,
        engine,
        can_configure: status.can_configure,
        first,
        needed_prompts,
        deletable: KINDS.into_iter().filter(deletable).collect(),
        backups: home
            .join("backups/hub")
            .join(chrono::Local::now().format("%Y%m%d-%H%M%S%.3f").to_string()),
    };

    let large = |key: &Key| {
        let here = local.get(key).and_then(|local| local.as_ref().ok()).map_or(0, |local| local.size);
        let header = engine.catalog_header(key.kind.sync_kind(), &key.id);
        let on_hub = header.and_then(|header| header.meta["sizeBytes"].as_u64()).unwrap_or(0);
        here.max(on_hub) > LARGE_BYTES
    };
    let (large, small): (Vec<&Key>, Vec<&Key>) = keys.iter().partition(|key| large(key));
    let mut batches: Vec<&[&Key]> = Vec::new();
    for kind in KINDS {
        let start = small.partition_point(|key| key.kind < kind);
        let end = small.partition_point(|key| key.kind <= kind);
        batches.extend(small[start..end].chunks(CONCURRENCY));
    }
    let first_large = batches.len();
    batches.extend(large.chunks(1));

    let mut outcome = Outcome::default();
    for (index, chunk) in batches.iter().enumerate() {
        let steps = chunk.iter().map(|key| {
            pass.align(key, local.get(key), record.items.get(&key.label()).cloned())
        });
        let results = futures::future::join_all(steps).await;
        let mut transferred = false;
        for (key, result) in chunk.iter().zip(results) {
            let at = (home.to_owned(), (*key).clone());
            match result {
                Ok(step) => {
                    transferred |= step.changed || step.published;
                    outcome.changed |= step.changed;
                    if step.published {
                        outcome.published.push(key.label());
                    }
                    outcome.backups.extend(step.backup);
                    match step.mark {
                        Some(mark) => record.items.insert(key.label(), mark),
                        None => record.items.remove(&key.label()),
                    };
                    problems().remove(&at);
                }
                Err(mut problem) => {
                    let mut problems = problems();
                    let known = problems.get(&at);
                    if index >= first_large && !problem.settled && !problem.waiting() {
                        problem.back_off(known);
                        transferred = true;
                    }
                    problem.stamp = stamp_of(local.get(key));
                    problem.chunks = status.chunks;
                    if known.is_none_or(|known| known.reason != problem.reason) {
                        tracing::warn!("[hub_assets] {} 没有同步: {}", key.label(), problem.reason);
                    }
                    problems.insert(at, problem);
                }
            }
        }
        if index >= first_large && transferred {
            outcome.more = index + 1 < batches.len();
            break;
        }
    }
    problems().retain(|(at, key), _| at != home || keys.contains(key));
    if load_record(home).as_ref() != Some(&record) {
        let bytes = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
        write_file(&record_path(home), &bytes)?;
    }
    Ok(outcome)
}

fn stamp_of(local: Option<&Result<Local, String>>) -> Option<String> {
    Some(local?.as_ref().ok()?.stamp.clone())
}

fn parse(label: &str) -> Option<Key> {
    let (name, id) = label.split_once('/')?;
    let kind = KINDS.into_iter().find(|kind| kind.name() == name)?;
    Some(Key::new(kind, id))
}

impl Pass<'_> {
    async fn align(
        &self,
        key: &Key,
        local: Option<&Result<Local, String>>,
        mark: Option<Mark>,
    ) -> Result<Step, Problem> {
        let header = self.engine.catalog_header(key.kind.sync_kind(), &key.id);
        let live = header.as_ref().filter(|header| !header.deleted);
        let stamp = match local {
            Some(Ok(local)) => Some(&local.stamp),
            Some(Err(reason)) => return Err(Problem::retry(reason)),
            None => None,
        };
        // 软链接不在扫描结果里，但位置占着：用户自己管，不碰。
        if stamp.is_none() && key.path(self.home).symlink_metadata().is_ok() {
            return Ok(Step::default());
        }
        let current = live.zip(mark.as_ref()).is_some_and(|(h, mark)| h.revision == mark.revision);
        if current && stamp == mark.as_ref().map(|mark| &mark.stamp) {
            return Ok(Step { mark, ..Step::default() });
        }
        let editable = live.is_none() || current;
        if editable && local.is_some_and(|local| local.as_ref().is_ok_and(Local::unsettled)) {
            return Ok(Step { mark, ..Step::default() });
        }
        if let Some(known) = problems().get(&(self.home.to_owned(), key.clone())) {
            if known.waiting() && known.stamp.as_ref() == stamp {
                return Err(known.clone());
            }
            if known.settled && known.chunks == self.engine.status().chunks && known.stamp.as_ref() == stamp && editable {
                return Err(known.clone());
            }
        }
        let content = match stamp {
            Some(_) => Some(self.read(key).await?),
            None => None,
        };
        // 软链接、空目录等没有可同步内容的 Skill。
        if matches!(&content, Some(Content::Skill(files)) if files.is_empty()) && live.is_none() {
            return Ok(Step::default());
        }
        let hash = content.as_ref().map(Content::hash);
        let edited = mark.as_ref().is_some_and(|mark| hash.as_ref() != Some(&mark.hash));

        match (live, content) {
            (Some(header), None) if current && self.can_configure && self.deletable.contains(&key.kind) => {
                self.unpublish(key, header).await
            }
            (Some(header), Some(_)) if current && !edited => {
                Ok(Step { mark: Some(self.mark(key, header.revision).await?), ..Step::default() })
            }
            (Some(header), Some(content)) if current && self.can_configure => {
                self.publish(key, content, header.revision).await
            }
            (Some(_), content) => {
                let keep = content.filter(|_| mark.is_none() || edited);
                self.download(key, keep).await
            }
            (None, None) => Ok(Step::default()),
            // 有过对应关系而目录里没有了。同步途中凭据失效、会话切换时目录也是空的，向 Hub 核实过才算删了。
            (None, Some(content)) if mark.is_some() => match self.fetch(key).await? {
                None => self.retire(key),
                Some(_) => self.download(key, Some(content).filter(|_| edited)).await,
            },
            (None, Some(_)) if !self.can_configure => Ok(Step::default()),
            (None, Some(content)) => match header {
                Some(tombstone) if self.outdated(key) => {
                    tracing::info!("[hub_assets] {} 已在 Hub 上删除 (v{})", key.label(), tombstone.revision);
                    self.retire(key)
                }
                tombstone => {
                    self.publish(key, content, tombstone.map_or(0, |header| header.revision)).await
                }
            },
        }
    }

    /// 有删除记录的条目，本机这份是不是删除前留下的旧东西。
    fn outdated(&self, key: &Key) -> bool {
        self.first && !(key.kind == Kind::Prompt && self.needed_prompts.contains(&key.id))
    }

    async fn read(&self, key: &Key) -> Result<Content, Problem> {
        let (home, target, providers) = (self.home.to_owned(), key.clone(), self.providers.clone());
        crate::rt::spawn_blocking(move || Content::read(&home, &target, &providers))
            .await
            .map_err(Problem::retry)?
            // 专家等的是服务商，文件不变也要再试。
            .map_err(if key.kind == Kind::Expert { Problem::retry } else { Problem::settled })
    }

    /// 记下本机现在的内容对应 Hub 的哪一版。
    async fn mark(&self, key: &Key, revision: u64) -> Result<Mark, Problem> {
        let stamp = look(self.home, key).map_err(Problem::retry)?.stamp;
        let hash = self.read(key).await?.hash();
        Ok(Mark { revision, hash, stamp })
    }

    async fn publish(&self, key: &Key, content: Content, base: u64) -> Result<Step, Problem> {
        // 先记样子再传：传的过程中又改了，下一轮能看出来。
        let stamp = look(self.home, key).map_err(Problem::retry)?.stamp;
        let (meta, hash) = (content.meta(&key.id), content.hash());
        let body = content.body(self.engine).await?;
        let put = |base| {
            self.engine.put_item(key.kind.sync_kind(), &key.id, base, meta.clone(), body.clone())
        };
        let mut result = put(base).await?;
        // 首次追平的目录不含删除记录，要从冲突里得知。
        if let HubSyncWriteResult::Conflict { conflict } = &result {
            if conflict.deleted && self.outdated(key) {
                return self.retire(key);
            }
            if conflict.deleted {
                result = put(conflict.current_rev).await?;
            }
        }
        match result {
            HubSyncWriteResult::Applied { header } => Ok(Step {
                mark: Some(Mark { revision: header.revision, hash, stamp }),
                published: true,
                ..Step::default()
            }),
            HubSyncWriteResult::Conflict { .. } => {
                Err(Problem::retry("changed on another device at the same time"))
            }
        }
    }

    /// 用户在管理设备上删掉了：Hub 上也删，其他设备随后跟着删。Hub 的内容先留一份在本机备份里。
    async fn unpublish(&self, key: &Key, header: &SyncItemHeader) -> Result<Step, Problem> {
        let content = self.fetch(key).await?.map(|(content, _)| content);
        let backup = content.map(|content| self.back_up(key, &content)).transpose()?;
        let kind = key.kind.sync_kind();
        match self.engine.delete_item(kind, &key.id, header.revision).await? {
            HubSyncWriteResult::Applied { .. } => {
                Ok(Step { published: true, backup, ..Step::default() })
            }
            HubSyncWriteResult::Conflict { .. } => {
                Err(Problem::retry("changed on another device at the same time"))
            }
        }
    }

    async fn fetch(&self, key: &Key) -> Result<Option<(Content, u64)>, Problem> {
        let read = self.engine.get_item(key.kind.sync_kind(), &key.id).await?;
        let Some(item) = read.item.filter(|item| !item.deleted) else { return Ok(None) };
        let files = match key.folder(self.home) {
            Some(folder) => decode_files(self.engine, &item.body, &folder).await?,
            None => Files::new(),
        };
        let content = Content::from_body(key.kind, &item.body, files).map_err(Problem::retry)?;
        Ok(Some((content, item.revision)))
    }

    /// 换成 Hub 的内容；`keep` 是本机独有、要先备份的内容。
    async fn download(&self, key: &Key, keep: Option<Content>) -> Result<Step, Problem> {
        let Some((content, revision)) = self.fetch(key).await? else {
            // 刚被删掉：随后的变更通知会再对齐一次。
            return Err(Problem::retry("removed from the Hub just now"));
        };
        let same = keep.as_ref().is_some_and(|local| local.hash() == content.hash());
        let mut step = Step::default();
        if !same {
            step.backup = keep.map(|local| self.back_up(key, &local)).transpose()?;
            let content = match content {
                Content::Expert(config) => {
                    let exists = |id: &str| {
                        self.engine
                            .catalog_header(SyncKind::Provider, id)
                            .is_some_and(|header| !header.deleted)
                    };
                    Content::Expert(
                        expert_to_local(config, self.providers, exists).map_err(Problem::retry)?,
                    )
                }
                other => other,
            };
            let (home, target) = (self.home.to_owned(), key.clone());
            crate::rt::spawn_blocking(move || content.write(&home, &target))
                .await
                .map_err(Problem::retry)?
                .map_err(Problem::retry)?;
            step.changed = true;
        }
        step.mark = Some(self.mark(key, revision).await?);
        Ok(step)
    }

    fn back_up(&self, key: &Key, content: &Content) -> Result<PathBuf, Problem> {
        let local = match content.clone() {
            Content::Expert(config) => {
                Content::Expert(expert_to_local(config, self.providers, |_| false).map_err(Problem::retry)?)
            }
            other => other,
        };
        local.write(&self.backups, key).map_err(Problem::retry)?;
        Ok(key.path(&self.backups))
    }

    /// Hub 上删了：本机整个移到备份里（连同没参与同步的文件）。
    fn retire(&self, key: &Key) -> Result<Step, Problem> {
        let mut paths = vec![(key.path(self.home), key.path(&self.backups))];
        if key.kind == Kind::Mcp {
            paths.extend(key.folder(self.home).zip(key.folder(&self.backups)));
        }
        let backup = paths[0].1.clone();
        for (from, to) in paths {
            if from.symlink_metadata().is_err() {
                continue;
            }
            fs::create_dir_all(to.parent().unwrap_or(&self.backups))
                .and_then(|()| fs::rename(&from, &to))
                .map_err(|error| Problem::retry(format!("{}: {error}", from.display())))?;
        }
        Ok(Step { changed: true, backup: Some(backup), ..Step::default() })
    }
}

/// 给界面看的共享状态。
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetState {
    /// 本机能不能改共享的那些。
    pub can_edit: bool,
    /// 来自 Hub 的条目：`<类型>/<id>`。
    pub shared: Vec<String>,
    /// 入网后仍只在本机的条目：普通设备自己加的、软链接进来的。
    pub local_only: Vec<String>,
    /// 没同步成的条目与原因。
    pub problems: BTreeMap<String, String>,
}

pub fn state(home: &Path, engine: &HubSyncEngine) -> AssetState {
    let status = engine.status();
    if !status.configured {
        return AssetState { can_edit: true, ..AssetState::default() };
    }
    let shared: BTreeSet<String> =
        load_record(home).map(|record| record.items.into_keys().collect()).unwrap_or_default();
    let problems: BTreeMap<String, String> = problems()
        .iter()
        .filter(|((at, _), _)| at == home)
        .map(|((_, key), problem)| (key.label(), problem.reason.clone()))
        .collect();
    AssetState {
        can_edit: status.can_configure && status.online,
        local_only: installed(home)
            .filter(|label| !shared.contains(label) && !problems.contains_key(label))
            .collect(),
        shared: shared.into_iter().collect(),
        problems,
    }
}

/// 本机能用的全部条目，含软链接进来的；内置的不算。只列目录，不看内容。
fn installed(home: &Path) -> impl Iterator<Item = String> + '_ {
    KINDS.into_iter().flat_map(move |kind| {
        fs::read_dir(home.join(kind.dir())).into_iter().flatten().flatten().filter_map(move |entry| {
            let path = entry.path();
            let id = match kind.extension() {
                Some(extension) => path.extension().filter(|have| *have == extension).and(path.file_stem()),
                None => path.is_dir().then(|| path.file_name()).flatten(),
            }?;
            let id = id.to_str().filter(|id| shareable(kind, id))?;
            Some(Key::new(kind, id).label())
        })
    })
}

/// 界面改专家前的检查：共享的只有管理设备在线时能改，其余改了也会被换回去。
pub fn require_editable(home: &Path, engine: &HubSyncEngine, labels: &[String]) -> Result<(), String> {
    let shared = state(home, engine).shared;
    if labels.iter().any(|label| shared.contains(label)) {
        return require_manager(home, engine);
    }
    Ok(())
}

/// 入网后只有管理设备在线时能改；没入网的总能改。
pub fn require_manager(home: &Path, engine: &HubSyncEngine) -> Result<(), String> {
    if state(home, engine).can_edit {
        return Ok(());
    }
    Err(if engine.status().can_configure {
        "Hub 当前离线，无法修改共享的内容".into()
    } else {
        "只有管理设备能修改共享的内容".into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use berth_mesh::hub::{HubConfig, HubServer};
    use berth_mesh::{join_hub, HubSyncCacheConfig, MeshMembership};

    struct Device {
        data: tempfile::TempDir,
        root: tempfile::TempDir,
        engine: HubSyncEngine,
        node_id: String,
        providers: Providers,
    }

    async fn hub() -> (HubServer, tempfile::TempDir) {
        let local = std::net::SocketAddr::from(([127, 0, 0, 1], 0));
        let dir = tempfile::tempdir().unwrap();
        let config = HubConfig::new(local, local, dir.path().to_path_buf());
        (HubServer::start(config).await.unwrap(), dir)
    }

    impl Device {
        async fn join(hub: &HubServer, controller: bool) -> Self {
            let token = hub.store().create_token(None, Some(600)).unwrap().token;
            let url = format!("http://{}", hub.api_addr());
            let data = tempfile::tempdir().unwrap();
            let (identity, _) = join_hub(data.path(), &url, &token, "d", "0.46.0").await.unwrap();
            let node_id = identity.node_id().to_string();
            hub.store().set_controller(&node_id, controller).unwrap();
            let engine = HubSyncEngine::open(data.path(), HubSyncCacheConfig::default()).unwrap();
            Self { data, root: tempfile::tempdir().unwrap(), engine, node_id, providers: Providers::new() }
        }

        fn home(&self) -> &Path {
            self.root.path()
        }

        fn put(&self, path: &str, text: impl AsRef<[u8]>) {
            let path = self.home().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }

        /// 当作早就停笔了。
        fn age(&self, path: &str) {
            let file = fs::File::options().write(true).open(self.home().join(path)).unwrap();
            file.set_modified(SystemTime::now() - LARGE_SETTLED * 2).unwrap();
        }

        fn get(&self, path: &str) -> Option<String> {
            fs::read(self.home().join(path)).ok().map(|raw| String::from_utf8_lossy(&raw).into_owned())
        }

        async fn sync(&self) -> Outcome {
            self.engine.sync_once().await.unwrap();
            sync(self.home(), &self.engine, &self.providers).await.unwrap()
        }
    }

    const EXPERT: &str = r#"{"name":"Dev","prompt":"dev","skills":["s"],"mcp":["m"]}"#;

    #[tokio::test]
    async fn edits_and_deletions_on_a_managing_device_reach_every_device() {
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub, true).await, Device::join(&hub, false).await);
        let user = dirs::home_dir().unwrap();
        a.put("experts/dev.json", EXPERT);
        a.put("prompts/dev.md", "v1");
        a.put("prompts/other.md", "other");
        a.put("guides/guide.md", "rules");
        a.put("skills/s/SKILL.md", "---\nname: s\ndescription: \"Does s\"\n---\n");
        a.put("skills/s/run.sh", "#!/bin/sh\n");
        a.put("skills/s/logo.png", [0u8, 159, 146, 150]);
        // 登录状态、个人数据、环境与密钥留在本机。
        a.put("skills/s/.gitignore", "data/\n");
        a.put("skills/s/data/auth.json", "secret");
        a.put("skills/s/.env", "TOKEN=1");
        a.put("skills/s/.venv/lib.py", "x");
        let config = json!({ "command": user.join("bin/m"), "args": [a.home().join("mcp/m/s.py")] });
        a.put("mcp/m.json", config.to_string());
        a.put("mcp/m/s.py", "print()");
        a.put("mcp/m/calls.jsonl", "{}");
        // 内置的跟着程序走，不上传。
        a.put("prompts/berth-assistant.md", "built in");
        a.put("skills/berth/SKILL.md", "built in");

        let first = a.sync().await;
        assert_eq!(first.published, ["prompt/dev", "prompt/other", "guide/guide", "skill/s", "mcp/m", "expert/dev"]);
        assert!(!first.changed && problems().keys().all(|(at, _)| at != a.home()));
        let again = a.sync().await;
        assert!(!again.changed && again.published.is_empty());

        assert!(b.sync().await.changed);
        assert_eq!(b.get("prompts/dev.md").unwrap(), "v1");
        assert_eq!(b.get("guides/guide.md").unwrap(), "rules");
        assert_eq!(fs::read(b.home().join("skills/s/logo.png")).unwrap(), [0u8, 159, 146, 150]);
        let skill = a.engine.catalog_header(SyncKind::Custom("skill".into()), "s").unwrap();
        assert_eq!(skill.meta["description"], "Does s");
        for private in ["skills/s/data", "skills/s/.env", "skills/s/.venv", "mcp/m/calls.jsonl", "skills/berth"] {
            assert!(!b.home().join(private).exists(), "{private}");
        }
        let mcp: Value = serde_json::from_str(&b.get("mcp/m.json").unwrap()).unwrap();
        assert_eq!(mcp, json!({ "command": "${HOME}/bin/m", "args": ["${BERTH_HOME}/mcp/m/s.py"] }));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = b.home().join("skills/s/run.sh").metadata().unwrap().permissions().mode();
            assert_eq!(mode & 0o111, 0o111);
        }
        assert!(!b.sync().await.changed);

        // 直接改文件（编辑器、Agent）也会传到各设备；删掉的文件、条目跟着删。
        a.put("prompts/dev.md", "v2");
        fs::remove_file(a.home().join("skills/s/run.sh")).unwrap();
        fs::remove_file(a.home().join("prompts/other.md")).unwrap();
        b.put("skills/s/data/mine.json", "kept");
        assert_eq!(a.sync().await.published, ["prompt/dev", "prompt/other", "skill/s"]);
        let outcome = b.sync().await;
        assert_eq!(b.get("prompts/dev.md").unwrap(), "v2");
        assert_eq!(b.get("skills/s/run.sh"), None);
        assert_eq!(b.get("skills/s/data/mine.json").unwrap(), "kept");
        assert_eq!(b.get("prompts/other.md"), None);
        // 只有被删的那条进备份；没在本机改过的旧缓存直接换。
        assert_eq!(outcome.backups.len(), 1);
        assert_eq!(fs::read_to_string(&outcome.backups[0]).unwrap(), "other");

        // 整类目录不见了是丢失，不是删除：从 Hub 补回来（旧逻辑没有自动下发）。
        fs::remove_dir_all(a.home().join("mcp")).unwrap();
        assert!(a.sync().await.published.is_empty());
        assert!(a.get("mcp/m/s.py").is_some());

        // 删掉后又重新建同名的，照常上传。
        a.put("prompts/other.md", "again");
        assert_eq!(a.sync().await.published, ["prompt/other"]);
        b.sync().await;
        assert_eq!(b.get("prompts/other.md").unwrap(), "again");
        hub.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn the_hub_wins_and_local_differences_are_backed_up() {
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub, true).await, Device::join(&hub, true).await);
        a.put("prompts/dev.md", "hub");
        a.put("prompts/gone.md", "gone");
        a.put("prompts/used.md", "used");
        a.put("experts/x.json", r#"{"name":"X","prompt":"used"}"#);
        a.sync().await;
        for gone in ["gone", "used"] {
            fs::remove_file(a.home().join(format!("prompts/{gone}.md"))).unwrap();
        }
        a.sync().await;

        // 首次对应：内容不同以 Hub 为准；早已删掉的不传回去（旧逻辑会让它复活），在用专家的提示词除外。
        b.put("prompts/dev.md", "old local");
        b.put("prompts/gone.md", "gone");
        b.put("prompts/used.md", "used");
        b.put("prompts/new.md", "new");
        let outcome = b.sync().await;
        assert_eq!(b.get("prompts/dev.md").unwrap(), "hub");
        assert_eq!(b.get("prompts/gone.md"), None);
        assert_eq!(outcome.published, ["prompt/new", "prompt/used"]);
        let mut kept: Vec<_> =
            outcome.backups.iter().map(|path| fs::read_to_string(path).unwrap()).collect();
        kept.sort();
        assert_eq!(kept, ["gone", "old local"]);

        // 两边都改过：先传到 Hub 的留下，后到的进备份。
        a.sync().await;
        a.put("prompts/dev.md", "from a");
        b.put("prompts/dev.md", "from b");
        a.sync().await;
        let outcome = b.sync().await;
        assert_eq!(b.get("prompts/dev.md").unwrap(), "from a");
        assert_eq!(fs::read_to_string(&outcome.backups[0]).unwrap(), "from b");

        // 降为普通设备：改共享的会换回来，自己加的留在本机、不上传。
        hub.store().set_controller(&b.node_id, false).unwrap();
        b.sync().await;
        b.put("prompts/dev.md", "mine");
        b.put("prompts/private.md", "private");
        assert!(require_editable(b.home(), &b.engine, &["prompt/dev".into()]).is_err());
        assert!(require_editable(b.home(), &b.engine, &["prompt/private".into()]).is_ok());
        assert!(require_manager(b.home(), &b.engine).is_err());
        assert!(b.sync().await.published.is_empty());
        assert_eq!(b.get("prompts/dev.md").unwrap(), "from a");
        assert_eq!(b.get("prompts/private.md").unwrap(), "private");
        assert_eq!(state(b.home(), &b.engine).local_only, ["prompt/private"]);

        // 凭据失效时目录是空的，文件不能跟着没；退网后全归本机。
        hub.store().revoke_device(&b.node_id).unwrap();
        let _ = b.engine.sync_once().await;
        assert!(!sync(b.home(), &b.engine, &b.providers).await.unwrap().changed);
        MeshMembership::remove(b.data.path()).unwrap();
        b.engine.reload_membership().unwrap();
        sync(b.home(), &b.engine, &b.providers).await.unwrap();
        assert_eq!(b.get("prompts/dev.md").unwrap(), "from a");
        assert!(!record_path(b.home()).exists());
        hub.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn a_default_provider_follows_the_provider_not_its_local_number() {
        let (hub, _dir) = hub().await;
        let mut a = Device::join(&hub, true).await;
        let mut b = Device::join(&hub, false).await;
        a.engine.sync_once().await.unwrap();
        let provider = json!({ "version": 2, "name": "P", "api_url": "u" });
        let put = a.engine.put_item(SyncKind::Provider, "provider_p", 0, json!({}), provider);
        assert!(matches!(put.await.unwrap(), HubSyncWriteResult::Applied { .. }));
        a.providers.insert(3, None);
        let expert = |id: i64| json!({ "name": "X", "runtime": { "agent": "pi", "provider": id } });
        a.put("experts/x.json", expert(3).to_string());

        // 服务商还没上 Hub 时先等着，不把本机编号传出去。
        assert!(a.sync().await.published.is_empty());
        a.providers.insert(3, Some("provider_p".into()));
        assert_eq!(a.sync().await.published, ["expert/x"]);

        // 对方还没收到这个服务商时也等；到了按对方的编号写。
        assert!(!b.sync().await.changed);
        b.providers.insert(8, Some("provider_p".into()));
        assert!(b.sync().await.changed);
        let read = |device: &Device| -> Value {
            serde_json::from_str(&device.get("experts/x.json").unwrap()).unwrap()
        };
        assert_eq!(read(&b), expert(8));
        assert_eq!(read(&a), expert(3));
        assert!(!b.sync().await.changed && a.sync().await.published.is_empty());

        // 服务商删了：其他设备拿到的专家不带它，而不是指向别的。
        a.engine.delete_item(SyncKind::Provider, "provider_p", 1).await.unwrap();
        a.providers.clear();
        a.put("experts/x.json", json!({ "name": "Y", "runtime": { "agent": "pi", "provider": 3 } }).to_string());
        assert_eq!(a.sync().await.published, ["expert/x"]);
        b.sync().await;
        assert_eq!(read(&b), json!({ "name": "Y", "runtime": { "agent": "pi" } }));
        hub.shutdown().await.unwrap();
    }

    /// 慢线路上大的不挡小的：停笔后一次传一条，没传成的隔一段时间再试。
    #[tokio::test]
    async fn large_items_wait_their_turn() {
        let (hub, _dir) = hub().await;
        let (a, b) = (Device::join(&hub, true).await, Device::join(&hub, false).await);
        let big = vec![b'x'; LARGE_BYTES as usize + 1];
        for skill in ["big1", "big2"] {
            a.put(&format!("skills/{skill}/SKILL.md"), &big);
        }
        a.put("skills/small/SKILL.md", "s");
        // 刚写完的大条目先等等，小的照常传。
        let first = a.sync().await;
        assert_eq!((first.published, first.more), (vec!["skill/small".to_owned()], false));
        a.age("skills/big1/SKILL.md");
        a.age("skills/big2/SKILL.md");
        let second = a.sync().await;
        assert_eq!((second.published, second.more), (vec!["skill/big1".to_owned()], true));
        assert_eq!(a.sync().await.published, ["skill/big2"]);
        assert!(!a.sync().await.more);
        // 下载也一样。
        assert!(b.sync().await.more);
        assert!(b.get("skills/small/SKILL.md").is_some() && b.get("skills/big2/SKILL.md").is_none());
        b.sync().await;
        assert!(b.get("skills/big2/SKILL.md").is_some());
        hub.shutdown().await.unwrap();

        let mut problem = Problem::retry("timed out");
        assert!(!problem.waiting());
        let mut waits = Vec::new();
        for _ in 0..12 {
            let known = problem.clone();
            problem.back_off(Some(&known));
            waits.push(problem.wait_until.unwrap().duration_since(Instant::now()).as_secs_f64().round() as u64);
        }
        assert_eq!(waits[..3], [60, 120, 240]);
        assert_eq!(waits[11], LARGE_RETRY_MAX.as_secs());
        assert!(problem.waiting());
    }

    #[tokio::test]
    async fn a_large_skill_is_shared_in_chunks_and_an_oversized_one_says_why() {
        let (hub, _dir) = hub().await;
        let a = Device::join(&hub, true).await;
        let b = Device::join(&hub, false).await;
        // 压不小的内容，打包后超过单个请求的上限：分块传。
        let mut seed = 1u32;
        let noise: Vec<u8> = (0..8 * 1024 * 1024)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                (seed >> 24) as u8
            })
            .collect();
        a.put("skills/big/SKILL.md", "big");
        a.put("skills/big/video.bin", noise);
        a.age("skills/big/SKILL.md");
        a.age("skills/big/video.bin");
        assert_eq!(a.sync().await.published, ["skill/big"]);
        assert!(b.sync().await.changed);
        assert!(b.get("skills/big/video.bin").is_some() && b.get("skills/big/video.bin") == a.get("skills/big/video.bin"));
        // 普通设备改了共享的，换回来的内容一样完整。
        b.put("skills/big/SKILL.md", "mine");
        b.age("skills/big/SKILL.md");
        b.age("skills/big/video.bin");
        b.sync().await;
        assert_eq!(b.get("skills/big/SKILL.md"), a.get("skills/big/SKILL.md"));

        // 再大就不读进内存，留在本机。
        a.put("skills/big/huge.bin", "");
        fs::File::options().write(true).open(a.home().join("skills/big/huge.bin")).unwrap().set_len(MAX_RAW_BYTES).unwrap();
        a.age("skills/big/huge.bin");
        a.put("skills/ok/SKILL.md", "ok");
        assert_eq!(a.sync().await.published, ["skill/ok"]);
        let state = state(a.home(), &a.engine);
        assert!(state.problems["skill/big"].contains("too large"), "{state:?}");
        assert_eq!(state.shared, ["skill/big", "skill/ok"]);
        assert!(a.get("skills/big/SKILL.md").is_some());
        hub.shutdown().await.unwrap();
    }

    #[test]
    fn unsafe_paths_from_the_hub_are_rejected() {
        for path in ["../x", "/etc/x", "a/../../x", "", "a\\b"] {
            assert!(decode_inline(&json!({ "files": { path: "x" } })).is_err(), "{path}");
        }
        assert!(Content::from_body(Kind::Expert, &json!({ "config": "x" }), Files::new()).is_err());
    }
}
