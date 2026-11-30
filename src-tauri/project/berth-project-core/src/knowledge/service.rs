use std::collections::{hash_map::DefaultHasher, BTreeMap, HashMap, HashSet};
use std::fs;
use std::hash::{Hash, Hasher};
use std::io;
use std::path::{Path, PathBuf};

use chrono::Utc;

use super::model::*;
use super::parser::{parse_markdown, split_frontmatter};

/// 知识库目录，相对空间目录（[`store`]）。
pub(super) const VAULT_DIR: &str = "knowledge";
/// 知识库所在的空间目录：笔记路径都相对它。代码路径（过期判定的 git）仍相对 `project_root`。
pub(super) fn store(project_root: &Path) -> io::Result<PathBuf> {
    crate::tasks::berth_dir(project_root)
        .map_err(|error| io::Error::new(io::ErrorKind::NotFound, error.message))
}
const MAX_DOCUMENT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_DOCUMENTS: usize = 5_000;
/// 根目录下没写 type 的笔记的类型。
const UNSORTED: &str = "未分类";
const STATUSES: [&str; 3] = ["草稿", "已确认", "已取代"];
const TYPES: [&str; 6] = ["地图", "概念", "模块", "决策", "经验", "来源"];
const SOURCE_KINDS: [&str; 5] = ["repo", "article", "paper", "video", "other"];
const HOME_NOTE: &str = "地图/首页.md";
/// 外部资料目录：`.md` 是来源笔记，PDF 原文件也收录（只读元数据，不解析）。
const SOURCE_DIR: &str = "来源";
/// 正文超过这么多行算「太长」，只提醒。
const LONG_NOTE_LINES: usize = 60;
/// 只提醒、不算错误的诊断。
const WARNING_KINDS: [&str; 2] = ["size_limit", "too_long"];

/// 扫描结果：对外的笔记 + 去掉 frontmatter 的正文。
struct Vault {
    documents: Vec<KnowledgeDocument>,
    bodies: Vec<String>,
    edges: Vec<KnowledgeEdge>,
    diagnostics: Vec<KnowledgeDiagnostic>,
}

// ponytail: 每次调用都重扫 vault（无缓存）；500 篇超过 300ms 时再加按 mtime 的缓存
pub fn snapshot(project_root: &Path) -> io::Result<KnowledgeSnapshot> {
    let vault = scan(project_root)?;
    let mut hasher = DefaultHasher::new();
    for document in &vault.documents {
        document.path.hash(&mut hasher);
        document.modified_at.hash(&mut hasher);
    }
    // 待入库读不了不影响笔记。
    let inbox = super::inbox::list(project_root).unwrap_or_default();
    inbox.iter().for_each(|item| item.path.hash(&mut hasher));
    Ok(KnowledgeSnapshot {
        root: store(project_root)?.display().to_string(),
        revision: format!("{}:{:016x}", vault.documents.len(), hasher.finish()),
        generated_at: Utc::now().to_rfc3339(),
        documents: vault.documents,
        edges: vault.edges,
        diagnostics: vault.diagnostics,
        inbox,
        inbox_dir: super::inbox::existing_dir(project_root),
    })
}

/// 标题、别名、标签、正文全文；空格分词，全部命中。
pub fn search(project_root: &Path, request: SearchRequest) -> io::Result<SearchResult> {
    let words = query_words(&request.query)?;
    let vault = scan(project_root)?;
    let documents = vault
        .documents
        .into_iter()
        .zip(vault.bodies)
        .filter(|(document, body)| matches(document, &body.to_lowercase(), &words))
        .map(|(document, _)| document)
        .take(request.limit.clamp(1, 200))
        .collect();
    Ok(SearchResult {
        query: words.join(" "),
        documents,
    })
}

/// Agent 检索（`berth knowledge search`）：命中规则同 `search`，标题 / 别名命中的排前面；
/// `note_type` 只看这一类。
pub fn find(
    project_root: &Path,
    query: &str,
    note_type: Option<&str>,
    limit: usize,
) -> io::Result<Vec<SearchHit>> {
    let words = query_words(query)?;
    let vault = scan(project_root)?;
    let mut hits = vault
        .documents
        .into_iter()
        .zip(vault.bodies)
        .filter(|(document, _)| note_type.is_none_or(|kind| document.note_type == kind))
        .filter_map(|(document, body)| {
            if !matches(&document, &body.to_lowercase(), &words) {
                return None;
            }
            let names = names(&document);
            let named = words.iter().any(|word| names.contains(word.as_str()));
            Some((
                !named,
                SearchHit {
                    snippet: snippet(&body, &words),
                    title: document.title,
                    note_type: document.note_type,
                    status: document.status,
                    excerpt: document.excerpt,
                },
            ))
        })
        .collect::<Vec<_>>();
    hits.sort_by_key(|(rank, _)| *rank);
    Ok(hits
        .into_iter()
        .map(|(_, hit)| hit)
        .take(limit.max(1))
        .collect())
}

/// 与仓库相对路径 `path` 相关的笔记（`berth knowledge for`）：`code` 覆盖它（同前端 `codeMentions`），
/// 或 `path` 是目录且 `code` 在它里面；不含已取代的。模块排前面。
pub fn covering(project_root: &Path, path: &str) -> io::Result<Vec<SearchHit>> {
    let path = path.trim().trim_start_matches("./").trim_end_matches('/');
    if path.is_empty() {
        return Err(invalid("path is required"));
    }
    let inside =
        |child: &str, parent: &str| child == parent || child.starts_with(&format!("{parent}/"));
    let mut hits = scan(project_root)?
        .documents
        .into_iter()
        // 已取代的笔记对改代码没有参考价值。
        .filter(|document| document.status != "已取代")
        .filter(|document| {
            document.code.iter().any(|code| {
                let code = code.trim_start_matches("./").trim_end_matches('/');
                inside(path, code) || inside(code, path)
            })
        })
        .map(|document| SearchHit {
            title: document.title,
            note_type: document.note_type,
            status: document.status,
            excerpt: document.excerpt,
            snippet: None,
        })
        .collect::<Vec<_>>();
    hits.sort_by_key(|hit| hit.note_type != "模块");
    Ok(hits)
}

/// 按标题（或别名）取一篇笔记；找不到为 `None`。
pub fn show(project_root: &Path, name: &str) -> io::Result<Option<NoteView>> {
    let vault = scan(project_root)?;
    let wanted = name.trim().to_lowercase();
    let index = vault
        .documents
        .iter()
        .position(|document| document.title.to_lowercase() == wanted)
        .or_else(|| {
            vault.documents.iter().position(|document| {
                document
                    .aliases
                    .iter()
                    .any(|alias| alias.to_lowercase() == wanted)
            })
        });
    let Some(index) = index else {
        return Ok(None);
    };
    let document = &vault.documents[index];
    let title_of = |id: &str| {
        vault
            .documents
            .iter()
            .find(|document| document.id == id)
            .map(|document| document.title.clone())
    };
    let mut view = NoteView {
        title: document.title.clone(),
        path: document.path.clone(),
        note_type: document.note_type.clone(),
        status: document.status.clone(),
        code: document.code.clone(),
        verified_at: document.verified_at.clone(),
        body: vault.bodies[index].clone(),
        outgoing: Vec::new(),
        backlinks: Vec::new(),
        broken: Vec::new(),
    };
    for edge in &vault.edges {
        if edge.source == document.id {
            match (edge.unresolved, title_of(&edge.target)) {
                (false, Some(title)) => view.outgoing.push(title),
                _ => view
                    .broken
                    .push(edge.target.trim_start_matches("unresolved:").to_owned()),
            }
        } else if edge.target == document.id {
            view.backlinks.extend(title_of(&edge.source));
        }
    }
    for list in [&mut view.outgoing, &mut view.backlinks, &mut view.broken] {
        let mut seen = HashSet::new();
        list.retain(|title| seen.insert(title.clone()));
    }
    Ok(Some(view))
}

fn query_words(query: &str) -> io::Result<Vec<String>> {
    let words = query
        .to_lowercase()
        .split_whitespace()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if words.is_empty() {
        return Err(invalid("query is required"));
    }
    Ok(words)
}

/// 小写的标题、别名。
fn names(document: &KnowledgeDocument) -> String {
    format!("{} {}", document.title, document.aliases.join(" ")).to_lowercase()
}

fn matches(document: &KnowledgeDocument, lower_body: &str, words: &[String]) -> bool {
    let head = format!(
        "{} {}",
        names(document),
        document.tags.join(" ").to_lowercase()
    );
    words
        .iter()
        .all(|word| head.contains(word.as_str()) || lower_body.contains(word.as_str()))
}

/// 正文里第一处命中所在行（跳过标题行），截成命中词附近的一小段。
fn snippet(body: &str, words: &[String]) -> Option<String> {
    const BEFORE: usize = 12;
    const WIDTH: usize = 48;
    body.lines()
        .map(str::trim)
        .filter(|line| !line.starts_with('#'))
        .find_map(|line| {
            let lower = line.to_lowercase();
            let at = words
                .iter()
                .filter_map(|word| lower.find(word.as_str()))
                .min()?;
            let chars = line.chars().collect::<Vec<_>>();
            let start = lower[..at]
                .chars()
                .count()
                .saturating_sub(BEFORE)
                .min(chars.len());
            let end = (start + WIDTH).min(chars.len());
            let text = chars[start..end].iter().collect::<String>();
            Some(format!(
                "{}{}{}",
                if start > 0 { "…" } else { "" },
                text.trim(),
                if end < chars.len() { "…" } else { "" }
            ))
        })
}

/// `code` 下文件在 `verified_at` 之后有提交的笔记；sha 不在历史中也算。
/// 按 sha 分组，每组一次 `git log`。非 git 仓库返回空。
pub fn stale(project_root: &Path) -> io::Result<StaleResult> {
    let mut groups = BTreeMap::<String, Vec<(String, Vec<String>)>>::new();
    for document in scan(project_root)?.documents {
        let code = document
            .code
            .into_iter()
            .filter(|path| !path.starts_with('~'))
            .collect::<Vec<_>>();
        if let (Some(sha), false) = (document.verified_at, code.is_empty()) {
            groups.entry(sha).or_default().push((document.path, code));
        }
    }
    let mut paths = Vec::new();
    for (sha, notes) in groups {
        let known = git(
            project_root,
            &["cat-file", "-e", &format!("{sha}^{{commit}}")],
        );
        if known.is_none() {
            if git(project_root, &["rev-parse", "--git-dir"]).is_none() {
                return Ok(StaleResult { paths: Vec::new() });
            }
            paths.extend(notes.into_iter().map(|(path, _)| path));
            continue;
        }
        let pathspecs = notes
            .iter()
            .flat_map(|(_, code)| code.iter().map(String::as_str))
            .collect::<HashSet<_>>();
        let range = format!("{sha}..HEAD");
        let mut args = vec![
            "log",
            "--relative",
            "--name-only",
            "--format=",
            &range,
            "--",
        ];
        args.extend(pathspecs);
        let changed = git(project_root, &args).unwrap_or_default();
        let changed = changed
            .lines()
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>();
        for (path, code) in notes {
            if code.iter().any(|prefix| {
                let prefix = prefix.trim_end_matches('/');
                changed
                    .iter()
                    .any(|file| *file == prefix || file.starts_with(&format!("{prefix}/")))
            }) {
                paths.push(path);
            }
        }
    }
    paths.sort();
    Ok(StaleResult { paths })
}

/// 只替换 frontmatter 中的 `status:` 一行，其余字节原样保留。
pub fn set_status(project_root: &Path, request: SetStatusRequest) -> io::Result<SetStatusResult> {
    if !STATUSES.contains(&request.status.as_str()) {
        return Err(invalid("Unsupported note status"));
    }
    let base = store(project_root)?;
    let vault = base.join(VAULT_DIR).canonicalize()?;
    let file = base.join(&request.path).canonicalize()?;
    if !file.starts_with(&vault) || !is_markdown(&file) {
        return Err(invalid("Path is not a knowledge note"));
    }
    let content = fs::read_to_string(&file)?;
    fs::write(&file, replace_status(&content, &request.status))?;
    Ok(SetStatusResult {
        path: request.path,
        status: request.status,
    })
}

pub(crate) fn replace_status(content: &str, status: &str) -> String {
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

fn scan(project_root: &Path) -> io::Result<Vault> {
    let mut vault = Vault {
        documents: Vec::new(),
        bodies: Vec::new(),
        edges: Vec::new(),
        diagnostics: Vec::new(),
    };
    // 空间目录还没建：空库。
    let Ok(root) = store(project_root)?.canonicalize() else {
        return Ok(vault);
    };
    let Ok(vault_root) = root.join(VAULT_DIR).canonicalize() else {
        return Ok(vault);
    };
    if !vault_root.starts_with(&root) {
        return Ok(vault);
    }
    let mut files = walkdir::WalkDir::new(&vault_root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .map(|entry| entry.into_path())
        .filter(|path| is_note(path, &vault_root) || is_source_file(path, &vault_root))
        // 软链指向 vault 外的文件不收录。
        .filter(|path| {
            path.canonicalize()
                .is_ok_and(|real| real.starts_with(&vault_root))
        })
        .collect::<Vec<_>>();
    files.sort();
    let mut pending = Vec::new();
    for path in files.into_iter().take(MAX_DOCUMENTS) {
        let Some(relative) = relative(&root, &path) else {
            continue;
        };
        let metadata = fs::metadata(&path)?;
        if !is_markdown(&path) {
            vault.bodies.push(String::new());
            vault
                .documents
                .push(source_file(&path, relative, &metadata));
            continue;
        }
        if metadata.len() > MAX_DOCUMENT_BYTES {
            vault.diagnostics.push(KnowledgeDiagnostic {
                kind: "size_limit".into(),
                message: "Markdown file exceeds 2 MiB and was skipped".into(),
                path: Some(relative),
            });
            continue;
        }
        let content = fs::read_to_string(&path)?;
        let parsed = parse_markdown(&content);
        let folder = path
            .parent()
            .and_then(|parent| parent.strip_prefix(&vault_root).ok())
            .and_then(|parent| parent.components().next())
            .and_then(|part| part.as_os_str().to_str())
            .unwrap_or_default()
            .to_string();
        vault.diagnostics.extend(
            format_problems(&root, &parsed, &folder, split_frontmatter(&content).1)
                .into_iter()
                .map(|(kind, message)| KnowledgeDiagnostic {
                    kind: kind.into(),
                    message,
                    path: Some(relative.clone()),
                }),
        );
        let id = format!("document:{relative}");
        pending.extend(
            parsed
                .links
                .into_iter()
                .map(|t| (id.clone(), t, "wikilink")),
        );
        pending.extend(
            parsed
                .supersedes
                .into_iter()
                .map(|t| (id.clone(), t, "supersedes")),
        );
        vault.bodies.push(split_frontmatter(&content).1.to_owned());
        vault.documents.push(KnowledgeDocument {
            id,
            path: relative,
            title: path
                .file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or("Untitled")
                .to_string(),
            excerpt: parsed.excerpt,
            // 根目录下没写 type 的笔记归「未分类」，面板照常显示，lint 提示归位。
            note_type: parsed.note_type.unwrap_or_else(|| {
                if folder.is_empty() {
                    UNSORTED.into()
                } else {
                    folder
                }
            }),
            status: parsed.status.unwrap_or_else(|| "已确认".into()),
            tags: parsed.tags,
            aliases: parsed.aliases,
            code: parsed.code,
            sources: parsed.sources,
            verified_at: parsed.verified_at,
            url: parsed.url,
            digested: parsed.digested,
            headings: parsed.headings,
            modified_at: modified_secs(&metadata),
        });
    }
    vault.edges = resolve_edges(&vault.documents, pending);
    Ok(vault)
}

/// `来源/` 下的原文件（PDF）：文件名即标题，可被 `[[标题]]` 链接；没有正文与 frontmatter。
fn source_file(path: &Path, relative: String, metadata: &fs::Metadata) -> KnowledgeDocument {
    KnowledgeDocument {
        id: format!("document:{relative}"),
        path: relative,
        title: path
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("Untitled")
            .to_string(),
        excerpt: String::new(),
        note_type: SOURCE_DIR.into(),
        status: "已确认".into(),
        tags: Vec::new(),
        aliases: Vec::new(),
        code: Vec::new(),
        sources: Vec::new(),
        verified_at: None,
        url: None,
        digested: None,
        headings: Vec::new(),
        modified_at: modified_secs(metadata),
    }
}

/// 体检报告：`errors` 必须修，`warnings` 逐条判断；路径相对 vault。
#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LintReport {
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    pub notes: usize,
    pub drafts: usize,
}

/// 知识库体检：格式、重名、断链、孤立、首页、过期。只读。
pub fn lint(project_root: &Path) -> io::Result<LintReport> {
    let vault = scan(project_root)?;
    let note = |path: &str| {
        path.trim_start_matches(VAULT_DIR)
            .trim_start_matches('/')
            .to_owned()
    };
    let mut report = LintReport {
        notes: vault.documents.len(),
        drafts: vault
            .documents
            .iter()
            .filter(|d| d.status == "草稿")
            .count(),
        ..LintReport::default()
    };
    for diagnostic in &vault.diagnostics {
        let line = format!(
            "{}: {}",
            note(diagnostic.path.as_deref().unwrap_or_default()),
            diagnostic.message
        );
        if WARNING_KINDS.contains(&diagnostic.kind.as_str()) {
            report.warnings.push(line);
        } else {
            report.errors.push(line);
        }
    }
    let mut titles = HashMap::new();
    for document in &vault.documents {
        if let Some(previous) = titles.insert(document.title.to_lowercase(), &document.path) {
            report.errors.push(format!(
                "{}: 标题与 {} 重复",
                note(&document.path),
                note(previous)
            ));
        }
    }
    let mut urls = HashMap::new();
    for document in &vault.documents {
        let Some(url) = &document.url else { continue };
        if let Some(previous) = urls.insert(url.trim_end_matches('/'), &document.path) {
            report.errors.push(format!(
                "{}: 来源 url 与 {} 重复",
                note(&document.path),
                note(previous)
            ));
        }
    }
    let mut linked = HashSet::new();
    for edge in &vault.edges {
        if edge.unresolved {
            report.errors.push(format!(
                "{}: 断链 [[{}]]",
                note(edge.source.trim_start_matches("document:")),
                edge.target.trim_start_matches("unresolved:")
            ));
        } else {
            linked.insert(edge.source.as_str());
            linked.insert(edge.target.as_str());
        }
    }
    for document in &vault.documents {
        // 来源（笔记与原文件）是被引用的资料，没人链接也正常：插件存进来后由用户自己整理。
        if !linked.contains(document.id.as_str())
            && document.path.to_ascii_lowercase().ends_with(".md")
            && document.note_type != "来源"
        {
            report.errors.push(format!(
                "{}: 孤立笔记（无出链也无入链）",
                note(&document.path)
            ));
        }
    }
    // 空库（新空间）不算缺首页：首页随首批笔记一起写；只有插件存进来的来源也不算。
    let own_notes = vault.documents.iter().any(|document| document.note_type != "来源");
    if own_notes && !store(project_root)?.join(VAULT_DIR).join(HOME_NOTE).is_file() {
        report.errors.push(format!("缺少 {HOME_NOTE}（面板首页）"));
    }
    for path in stale(project_root)?.paths {
        report.warnings.push(format!(
            "{}: 可能过期（code 在 verified_at 之后有提交）",
            note(&path)
        ));
    }
    Ok(report)
}

/// 来源笔记按 url 查（忽略末尾 `/`，与体检的重复判定一致），返回相对项目根的路径。
pub fn find_source(project_root: &Path, url: &str) -> io::Result<Option<String>> {
    let url = url.trim().trim_end_matches('/');
    Ok(scan(project_root)?
        .documents
        .into_iter()
        .find(|document| {
            document
                .url
                .as_deref()
                .is_some_and(|own| own.trim_end_matches('/') == url)
        })
        .map(|document| document.path))
}

/// 写一篇来源笔记 `来源/<标题>.md`：frontmatter 带 `type: 来源`、`kind: other`（不判断类型，用户自己改）、
/// url、title、added_at、`digested: false`，`meta` 并入（不覆盖这些键）；正文是 `markdown`。
/// 标题清洗成合法文件名，与已有笔记重名时加序号；先写临时文件再改名。
/// 返回 `Ok(新路径)`；同 url 已有时不写，返回 `Err(已有路径)`（都相对项目根）。
pub fn add_source(
    project_root: &Path,
    url: &str,
    title: &str,
    markdown: &str,
    meta: Option<&serde_json::Map<String, serde_json::Value>>,
) -> io::Result<Result<String, String>> {
    let url = url.trim();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "url must be http(s)"));
    }
    if let Some(path) = find_source(project_root, url)? {
        return Ok(Err(path));
    }
    let taken: HashSet<String> = scan(project_root)?
        .documents
        .iter()
        .map(|document| document.title.to_lowercase())
        .collect();
    let dir = store(project_root)?.join(VAULT_DIR).join(SOURCE_DIR);
    fs::create_dir_all(&dir)?;
    let base = file_stem(title);
    let stem = (1..)
        .map(|n| if n == 1 { base.clone() } else { format!("{base} {n}") })
        .find(|stem| !taken.contains(&stem.to_lowercase()) && !dir.join(format!("{stem}.md")).exists())
        .unwrap_or(base);
    let mut front = serde_yaml::Mapping::new();
    for (key, value) in [
        ("type", "来源".into()),
        ("kind", "other".into()),
        ("url", url.into()),
        ("title", title.trim().into()),
        ("added_at", chrono::Local::now().format("%Y-%m-%d").to_string().into()),
        ("digested", serde_yaml::Value::Bool(false)),
    ] {
        front.insert(key.into(), value);
    }
    for (key, value) in meta.into_iter().flatten() {
        let key = serde_yaml::Value::from(key.as_str());
        if !front.contains_key(&key) {
            let value = serde_yaml::to_value(value)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
            front.insert(key, value);
        }
    }
    let front = serde_yaml::to_string(&front).map_err(io::Error::other)?;
    let file = dir.join(format!("{stem}.md"));
    let temporary = dir.join(format!(".{stem}.md.tmp"));
    fs::write(&temporary, format!("---\n{front}---\n\n{}\n", markdown.trim()))?;
    fs::rename(&temporary, &file)?;
    Ok(Ok(format!("{VAULT_DIR}/{SOURCE_DIR}/{stem}.md")))
}

/// 标题 → 文件名：去掉路径与双链里不合法的字符，压缩空白，最长 80 字。
fn file_stem(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| if c.is_control() || "/\\:*?\"<>|#^[]".contains(c) { ' ' } else { c })
        .collect();
    let stem: String = cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect();
    let stem = stem.trim_matches(|c: char| c == '.' || c.is_whitespace()).to_owned();
    if stem.is_empty() { "untitled".to_owned() } else { stem }
}

/// 单篇笔记的格式问题：`(kind, message)`。规则即 `berth guide knowledge` 的约定。
fn format_problems(
    root: &Path,
    parsed: &super::parser::ParsedMarkdown,
    folder: &str,
    body: &str,
) -> Vec<(&'static str, String)> {
    let mut problems = Vec::new();
    // 来源笔记记的是外部资料，没有 verified_at，改为必须有 url 与 kind；status 缺省为已确认。
    let source = parsed.note_type.as_deref() == Some("来源");
    for (key, missing) in [
        ("type", parsed.note_type.is_none()),
        ("verified_at", !source && parsed.verified_at.is_none()),
        ("url", source && parsed.url.is_none()),
        ("kind", source && parsed.kind.is_none()),
    ] {
        if missing {
            problems.push(("frontmatter", format!("缺少 frontmatter `{key}`")));
        }
    }
    if let Some(note_type) = &parsed.note_type {
        if !TYPES.contains(&note_type.as_str()) {
            problems.push(("frontmatter", format!("type `{note_type}` 不在约定取值内")));
        } else if folder.is_empty() {
            problems.push((
                "frontmatter",
                format!("笔记应放在类型目录 `{note_type}/` 下"),
            ));
        } else if note_type != folder {
            problems.push((
                "frontmatter",
                format!("type `{note_type}` 与所在目录 `{folder}` 不一致"),
            ));
        }
        if let Some(kind) = parsed.kind.as_deref().filter(|_| source) {
            if !SOURCE_KINDS.contains(&kind) {
                problems.push(("frontmatter", format!("kind `{kind}` 不在约定取值内")));
            }
        }
        if matches!(note_type.as_str(), "模块" | "经验") && parsed.code.is_empty() {
            problems.push(("frontmatter", "模块 / 经验必须有 `code`".to_owned()));
        }
    }
    if let Some(status) = &parsed.status {
        if !STATUSES.contains(&status.as_str()) {
            problems.push(("frontmatter", format!("status `{status}` 不在约定取值内")));
        }
    }
    for code in &parsed.code {
        if !code.starts_with('~') && !root.join(code).exists() {
            problems.push(("code_path", format!("code 路径不存在 `{code}`")));
        }
    }
    let lines = body.trim().lines().count();
    if lines > LONG_NOTE_LINES {
        problems.push(("too_long", format!("正文 {lines} 行，考虑拆分")));
    }
    problems
}

/// 已删除的会话分类、内置想法（后来的「想法」插件也已并进任务）、已退役的专家规矩写过的目录：旧库里可能还有，不当笔记。
const LEGACY_DIRS: [&str; 4] = ["记录", "交接", "想法", "专家"];

/// vault 里的 `.md` 都是笔记，除了根目录的 `README.md`（给人看的指针）、旧版写的目录（[`LEGACY_DIRS`]）与待入库清单。
fn is_note(path: &Path, vault_root: &Path) -> bool {
    let root_readme = path.parent() == Some(vault_root)
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("README.md"));
    is_markdown(path)
        && !root_readme
        && !LEGACY_DIRS
            .iter()
            .any(|dir| path.starts_with(vault_root.join(dir)))
        && !path.starts_with(vault_root.join(super::inbox::DIR))
}

/// `来源/` 下的 PDF。
fn is_source_file(path: &Path, vault_root: &Path) -> bool {
    path.is_file()
        && path.starts_with(vault_root.join(SOURCE_DIR))
        && path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
}

fn resolve_edges(
    documents: &[KnowledgeDocument],
    links: Vec<(String, String, &'static str)>,
) -> Vec<KnowledgeEdge> {
    let mut lookup = HashMap::new();
    for document in documents {
        lookup.insert(document.title.to_lowercase(), document.id.clone());
    }
    for document in documents {
        for alias in &document.aliases {
            lookup
                .entry(alias.to_lowercase())
                .or_insert_with(|| document.id.clone());
        }
    }
    links
        .into_iter()
        .enumerate()
        .map(|(index, (source, raw, kind))| {
            let target = lookup.get(&raw.to_lowercase()).cloned();
            KnowledgeEdge {
                id: format!("{kind}:{index}:{source}"),
                source,
                unresolved: target.is_none(),
                target: target.unwrap_or_else(|| format!("unresolved:{raw}")),
                kind: kind.into(),
            }
        })
        .collect()
}

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let mut command = std::process::Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command.args(args).current_dir(root).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

pub(super) fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

pub(super) fn is_markdown(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
}
fn relative(root: &Path, path: &Path) -> Option<String> {
    path.strip_prefix(root)
        .ok()
        .map(|path| path.to_string_lossy().replace('\\', "/"))
}
pub(super) fn modified_secs(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 登记成空间的临时项目。
    fn project() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        crate::space::testing::register(dir.path());
        dir
    }

    fn note(root: &Path, relative: &str, content: &str) {
        let path = store(root).unwrap().join(VAULT_DIR).join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    #[test]
    fn the_inbox_is_not_notes() {
        let root = project();
        note(root.path(), "模块/A.md", "---\ntype: 模块\n---\n# A");
        super::super::inbox::add(root.path(), "任务", "t", "T", "已完成", "[[没有的笔记]]").unwrap();
        super::super::inbox::add(root.path(), "任务", "u", "U", "已完成", "").unwrap();
        super::super::inbox::done(root.path(), "u", "不入库").unwrap();
        let result = snapshot(root.path()).unwrap();
        assert_eq!(result.documents.len(), 1);
        assert_eq!(result.inbox.len(), 1, "只算未处理的");
        assert_eq!(result.inbox_dir.as_deref(), Some("knowledge/待入库"));
        let report = lint(root.path()).unwrap();
        assert!(report.errors.iter().chain(&report.warnings).all(|line| !line.contains("待入库")), "{report:?}");
    }

    #[test]
    fn scans_only_vault_notes_and_resolves_links() {
        let root = project();
        fs::write(root.path().join("README.md"), "# outside").unwrap();
        note(root.path(), "README.md", "# 约定 [[A]]");
        note(
            root.path(),
            "模块/A.md",
            "---\ntype: 模块\naliases: [alpha]\n---\n# A\n[[B]] [[missing]]",
        );
        note(
            root.path(),
            "决策/B.md",
            "---\nstatus: 草稿\nsupersedes: [\"[[Alpha]]\"]\n---\n# B",
        );
        let result = snapshot(root.path()).unwrap();
        let titles = result
            .documents
            .iter()
            .map(|d| d.title.as_str())
            .collect::<Vec<_>>();
        assert_eq!(titles, ["B", "A"]);
        let b = &result.documents[0];
        assert_eq!((b.note_type.as_str(), b.status.as_str()), ("决策", "草稿"));
        assert_eq!(result.documents[1].status, "已确认");
        let edges = result
            .edges
            .iter()
            .map(|e| (e.kind.as_str(), e.target.as_str(), e.unresolved))
            .collect::<Vec<_>>();
        assert!(edges.contains(&("wikilink", "document:knowledge/决策/B.md", false)));
        assert!(edges.contains(&("wikilink", "unresolved:missing", true)));
        assert!(edges.contains(&("supersedes", "document:knowledge/模块/A.md", false)));
    }

    #[test]
    fn covering_finds_notes_by_code_path_in_both_directions() {
        let root = project();
        note(
            root.path(),
            "经验/坑.md",
            "---\ntype: 经验\ncode: [src/term/pty.rs]\n---\n# 坑",
        );
        note(
            root.path(),
            "模块/终端.md",
            "---\ntype: 模块\ncode: [src/term/]\n---\n# 终端",
        );
        note(
            root.path(),
            "模块/别的.md",
            "---\ntype: 模块\ncode: [src/termx/]\n---\n# 别的",
        );
        note(
            root.path(),
            "模块/旧终端.md",
            "---\ntype: 模块\nstatus: 已取代\ncode: [src/term/]\n---\n# 旧终端",
        );
        let titles = |path: &str| {
            covering(root.path(), path)
                .unwrap()
                .into_iter()
                .map(|hit| hit.title)
                .collect::<Vec<_>>()
        };
        // 文件：覆盖它的目录与文件本身，模块排前面。
        assert_eq!(titles("./src/term/pty.rs"), ["终端", "坑"]);
        // 目录：code 在它里面的也算；`src/termx/` 不是 `src/term` 的子目录。
        assert_eq!(titles("src/term/"), ["终端", "坑"]);
        assert!(titles("docs/a.md").is_empty());
        assert!(covering(root.path(), " / ").is_err());
    }

    #[test]
    fn root_notes_are_listed_as_unsorted_and_linted() {
        let root = project();
        note(root.path(), "README.md", "# 约定");
        note(root.path(), "z.md", "# z\n随手记");
        note(root.path(), "typed.md", "---\ntype: 概念\n---\n# typed");
        let result = snapshot(root.path()).unwrap();
        let notes = result
            .documents
            .iter()
            .map(|d| (d.title.as_str(), d.note_type.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(notes, [("typed", "概念"), ("z", "未分类")]);
        let errors = lint(root.path()).unwrap().errors;
        assert!(errors
            .iter()
            .any(|e| e == "typed.md: 笔记应放在类型目录 `概念/` 下"));
        assert!(errors.iter().any(|e| e == "z.md: 缺少 frontmatter `type`"));
    }

    #[test]
    fn search_matches_body_text() {
        let root = project();
        note(
            root.path(),
            "概念/termd.md",
            "# termd\n\n终端守护进程很长的正文",
        );
        note(root.path(), "概念/其他.md", "# 其他");
        let hits = search(
            root.path(),
            SearchRequest {
                query: "守护进程".into(),
                limit: 10,
            },
        )
        .unwrap();
        assert_eq!(hits.documents.len(), 1);
    }

    #[test]
    fn find_ranks_named_notes_first_and_filters_by_type() {
        let root = project();
        note(
            root.path(),
            "模块/终端.md",
            "---\ntype: 模块\n---\n# 终端\n\n很长的开头文字，用来把命中词推到后面去：termd 守护进程负责会话。",
        );
        note(
            root.path(),
            "概念/termd.md",
            "---\ntype: 概念\naliases: [守护]\n---\n# termd\n\n终端守护进程",
        );
        let hits = find(root.path(), "TermD", None, 10).unwrap();
        let titles = hits
            .iter()
            .map(|hit| hit.title.as_str())
            .collect::<Vec<_>>();
        assert_eq!(titles, ["termd", "终端"]);
        assert_eq!(
            hits[1].snippet.as_deref(),
            Some("…用来把命中词推到后面去：termd 守护进程负责会话。")
        );
        let only = find(root.path(), "termd", Some("模块"), 10).unwrap();
        assert_eq!(only.len(), 1);
        assert!(find(root.path(), "  ", None, 10).is_err());
    }

    #[test]
    fn show_finds_by_alias_and_lists_links_by_title() {
        let root = project();
        note(
            root.path(),
            "概念/A.md",
            "---\ntype: 概念\naliases: [alpha]\n---\n# A\n[[B]] [[B]] [[缺]]",
        );
        note(
            root.path(),
            "概念/B.md",
            "---\ntype: 概念\n---\n# B\n[[alpha]]",
        );
        let view = show(root.path(), "ALPHA").unwrap().unwrap();
        assert_eq!(view.title, "A");
        assert_eq!(view.outgoing, ["B"]);
        assert_eq!(view.backlinks, ["B"]);
        assert_eq!(view.broken, ["缺"]);
        assert!(view.body.starts_with("# A"));
        assert!(show(root.path(), "无").unwrap().is_none());
    }

    #[test]
    fn symlink_outside_vault_is_not_indexed() {
        let root = project();
        let outside = project();
        fs::write(outside.path().join("x.md"), "# X").unwrap();
        fs::create_dir_all(store(root.path()).unwrap().join(VAULT_DIR)).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), store(root.path()).unwrap().join(VAULT_DIR).join("概念"))
            .unwrap();
        assert!(snapshot(root.path()).unwrap().documents.is_empty());
    }

    #[test]
    fn set_status_rewrites_only_status_line() {
        let root = project();
        let original =
            "---\ntype: 决策\nstatus: 草稿     # 注释\nunknown: [x, y]\n---\n\n# T\nstatus: body\n";
        note(root.path(), "决策/T.md", original);
        set_status(
            root.path(),
            SetStatusRequest {
                path: "knowledge/决策/T.md".into(),
                status: "已确认".into(),
            },
        )
        .unwrap();
        let updated = fs::read_to_string(store(root.path()).unwrap().join(VAULT_DIR).join("决策/T.md")).unwrap();
        assert_eq!(
            updated,
            original.replace("status: 草稿     # 注释", "status: 已确认")
        );

        assert_eq!(
            replace_status("---\ntype: 决策\n---\nbody", "已取代"),
            "---\ntype: 决策\nstatus: 已取代\n---\nbody"
        );
        assert_eq!(
            replace_status("body", "已取代"),
            "---\nstatus: 已取代\n---\nbody"
        );
    }

    #[test]
    fn set_status_rejects_paths_outside_vault_and_bad_status() {
        let root = project();
        note(root.path(), "决策/T.md", "# T");
        fs::write(root.path().join("x.md"), "# X").unwrap();
        let request = |path: &str, status: &str| SetStatusRequest {
            path: path.into(),
            status: status.into(),
        };
        assert!(set_status(root.path(), request("x.md", "已确认")).is_err());
        assert!(set_status(
            root.path(),
            request("knowledge/../../x.md", "已确认")
        )
        .is_err());
        assert!(set_status(root.path(), request("knowledge/决策/T.md", "done")).is_err());
    }

    #[test]
    fn stale_flags_changed_code_and_unknown_sha() {
        let root = project();
        let run = |args: &[&str]| assert!(git(root.path(), args).is_some(), "git {args:?}");
        run(&["init", "-q"]);
        run(&["config", "user.email", "t@t"]);
        run(&["config", "user.name", "t"]);
        fs::create_dir_all(root.path().join("src/a")).unwrap();
        fs::write(root.path().join("src/a/x.rs"), "1").unwrap();
        fs::write(root.path().join("src/b.rs"), "1").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "base"]);
        let base = git(root.path(), &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        fs::write(root.path().join("src/a/x.rs"), "2").unwrap();
        run(&["commit", "-qam", "change"]);
        let fm =
            |code: &str, sha: &str| format!("---\ncode: [{code}]\nverified_at: {sha}\n---\n# n");
        note(root.path(), "模块/changed.md", &fm("src/a/", &base));
        note(root.path(), "模块/fresh.md", &fm("src/b.rs", &base));
        note(root.path(), "模块/unknown.md", &fm("src/b.rs", "deadbeef"));
        let result = stale(root.path()).unwrap();
        assert_eq!(
            result.paths,
            [
                "knowledge/模块/changed.md",
                "knowledge/模块/unknown.md"
            ]
        );
    }

    #[test]
    fn lint_reports_format_links_orphans_and_missing_home() {
        let root = project();
        let fm = |kind: &str| format!("---\ntype: {kind}\nverified_at: abc\n---\n");
        note(
            root.path(),
            "概念/A.md",
            &format!("{}# A\n[[B]] [[missing]]", fm("概念")),
        );
        note(root.path(), "概念/B.md", &format!("{}# B", fm("模块")));
        note(root.path(), "概念/C.md", &format!("{}# C", fm("概念")));
        note(
            root.path(),
            "思想/D.md",
            &format!("{}# D [[A]]", fm("思想")),
        );
        let report = lint(root.path()).unwrap();
        let has = |needle: &str| report.errors.iter().any(|line| line.contains(needle));
        assert!(has("概念/A.md: 断链 [[missing]]"), "{:?}", report.errors);
        assert!(has("概念/B.md: type `模块` 与所在目录 `概念` 不一致"));
        assert!(has("概念/B.md: 模块 / 经验必须有 `code`"));
        assert!(has("概念/C.md: 孤立笔记"));
        assert!(has("缺少 地图/首页.md"));
        assert!(!has("概念/A.md: 孤立"));
        assert!(has("思想/D.md: type `思想` 不在约定取值内"));
        // 必填只有 type 与 verified_at（模块 / 经验另要 code）。
        assert!(!has("缺少 frontmatter"), "{:?}", report.errors);
        assert_eq!(report.notes, 4);

        let empty = project();
        assert!(lint(empty.path()).unwrap().errors.is_empty());
    }
    #[test]
    fn knowledge_add_source_writes_a_lint_clean_note_once() {
        let root = project();
        note(root.path(), "地图/首页.md", "---\ntype: 地图\nverified_at: 2026-11-11\n---\n# 首页\n[[概念]]");
        note(root.path(), "概念/概念.md", "---\ntype: 概念\nverified_at: 2026-11-11\n---\n# 概念\n[[首页]]");
        note(root.path(), "来源/A b.md", "---\ntype: 来源\nkind: repo\nurl: https://old.dev\n---\n# 旧");
        let meta = serde_json::json!({ "via": "smart-search", "query": "q: x", "kind": "paper" });
        let added = add_source(
            root.path(),
            "https://a.dev/x/",
            "  A/b: c?  ",
            "# 正文",
            meta.as_object(),
        )
        .unwrap();
        let path = "knowledge/来源/A b c.md";
        assert_eq!(added, Ok(path.into()));
        let text = fs::read_to_string(store(root.path()).unwrap().join(path)).unwrap();
        assert!(text.contains("kind: other") && text.contains("digested: false"), "{text}");
        assert!(text.contains("via: smart-search") && text.contains("title: 'A/b: c?'"), "{text}");
        // 重名（忽略大小写）加序号；同 url（末尾 / 不计）不再写。
        let second = add_source(root.path(), "https://b.dev", "a B", "x", None).unwrap();
        assert_eq!(second, Ok("knowledge/来源/a B 2.md".into()));
        assert_eq!(
            add_source(root.path(), "https://a.dev/x", "other", "x", None).unwrap(),
            Err(path.into())
        );
        assert_eq!(find_source(root.path(), "https://a.dev/x").unwrap().as_deref(), Some(path));
        assert_eq!(find_source(root.path(), "https://none.dev").unwrap(), None);
        assert_eq!(file_stem(" ..[[]].. "), "untitled");
        let report = lint(root.path()).unwrap();
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        // 只有来源的库不要求首页
        let only = project();
        add_source(only.path(), "https://c.dev", "C", "x", None).unwrap().unwrap();
        assert!(lint(only.path()).unwrap().errors.is_empty());
    }

    #[test]
    fn lint_checks_source_notes_by_url_and_kind() {
        let root = project();
        let source = |url: &str, kind: &str| {
            format!("---\ntype: 来源\nkind: {kind}\nurl: {url}\n---\n# S\n[[T]]")
        };
        note(root.path(), "来源/T.md", &source("https://a.dev/x", "repo"));
        note(
            root.path(),
            "来源/U.md",
            &source("https://a.dev/x/", "blog"),
        );
        let report = lint(root.path()).unwrap();
        let has = |needle: &str| report.errors.iter().any(|line| line.contains(needle));
        assert!(
            has("来源/U.md: kind `blog` 不在约定取值内"),
            "{:?}",
            report.errors
        );
        assert!(has("来源/U.md: 来源 url 与 来源/T.md 重复"));
        // 来源不要求 status / sources / verified_at。
        assert!(!has("来源/T.md: 缺少"));
    }

    #[test]
    fn source_pdfs_are_listed_linkable_and_not_linted() {
        let root = project();
        let vault = store(root.path()).unwrap().join(VAULT_DIR);
        fs::create_dir_all(vault.join("来源")).unwrap();
        fs::create_dir_all(vault.join("概念")).unwrap();
        fs::write(vault.join("来源/Attention.PDF"), b"%PDF-1.7").unwrap();
        // 别的目录里的 PDF 和来源里的其他文件不收录。
        fs::write(vault.join("概念/附件.pdf"), b"%PDF-1.7").unwrap();
        fs::write(vault.join("来源/图.png"), b"").unwrap();
        note(
            root.path(),
            "地图/首页.md",
            "---\ntype: 地图\nverified_at: a\n---\n# 首页\n[[Attention]]",
        );
        let result = snapshot(root.path()).unwrap();
        let pdf = result
            .documents
            .iter()
            .find(|d| d.path.ends_with(".PDF"))
            .expect("来源 PDF");
        assert_eq!(
            (pdf.title.as_str(), pdf.note_type.as_str()),
            ("Attention", "来源")
        );
        assert_eq!(result.documents.len(), 2);
        assert!(result
            .edges
            .iter()
            .any(|e| e.target == pdf.id && !e.unresolved));
        let unlinked = project();
        fs::create_dir_all(store(unlinked.path()).unwrap().join(VAULT_DIR).join("来源")).unwrap();
        fs::write(store(unlinked.path()).unwrap().join(VAULT_DIR).join("来源/x.pdf"), b"").unwrap();
        let report = lint(unlinked.path()).unwrap();
        assert!(
            report.errors.iter().all(|line| !line.contains("x.pdf")),
            "{report:?}"
        );
    }
}
