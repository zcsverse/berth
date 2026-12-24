//! `open`：把一个会话整理成可以读完的样子。程序整理，不调模型。
//!
//! 写三样东西到运行时目录：`overview.md`（每轮要什么、做了什么、结果，步骤之间的关联）、`dialogue-NN.md`
//! （全部对话，发言给全文，每步带上改动、命令与报错的摘录，见 `digest`）、`steps/NNNN.md`（每步的完整参数与返回，
//! 按调用先后编号）。放得下就直接返回，不用再开文件。
//! 目录开头写明没读全的地方，缺什么说什么，不猜。

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime};

use berth_tool_core::session_events::{children, parent, sessions_named_in, Child};
use berth_tool_core::session_files::file_id;
use berth_tool_core::tool_parts::tool_detail;

use super::*;

/// 对话与全部参数、返回加起来不超过这么多就直接返回全文。
/// 各家 MCP 单次返回的上限在 1 万 token 上下；32 KB 英文约 8 千、中文约 1.1 万。
const INLINE_BYTES: usize = 32 * 1024;
/// 一段对话文件的大小，要让常见 Agent 一次读完：Codex 单次输出约 1 万 token（英文约 40 KB、中文约 28 KB），
/// Pi 是 50 KB 或 2000 行，Claude Code 是 2.5 万 token 或 2000 行，agy 是 800 行。
/// 单独一条发言就超过的不切，自成一段。
const PART_BYTES: usize = 32 * 1024;
const PART_LINES: usize = 780;
/// 关联里最多列几个文件、几组重复。
const LINKED: usize = 20;
/// 目录返回的上限；写进 `overview.md` 的总是全的。
const INDEX_BYTES: usize = 16 * 1024;
/// 对话里夹的系统注入与通知，超过这么多字就只留开头，全文另存。
const NOTE_CHARS: usize = 600;
/// 一条返回的摘录大约这么大。
const DIGEST_BYTES: usize = 3 * 1024;
/// 派活那一步里找子会话 id 时最多看这么多。
const DELEGATE_BYTES: usize = 64 * 1024;
const KEEP_SESSIONS: usize = 10;
const KEEP_BYTES: u64 = 512 * 1024 * 1024;

/// `[dev 1a2b3c4] 说明`：git 提交成功时自己打印的那一行；返回可能是套着 JSON 的，行首就成了引号或 `\n`。
static COMMITTED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?m)(?:^|"|\\n)\s*\[[^\]\n"]+ ([0-9a-f]{7,40})\] ([^\n"\\]+)"#).expect("valid pattern"));
static COMMIT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bgit\s(?:[^\n|;&]*\s)?commit\b").expect("valid pattern"));
/// `1a2b3c4 说明`：`git log --oneline` 一类打印的一行。
static LOGGED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?m)(?:^|"|\\n)([0-9a-f]{7,40}) ([^\n"\\]+)"#).expect("valid pattern"));

/// 这一步提交了什么。安静提交（`-q`）不打印提交行，常接一条 `git log`：里面的说明就是这条命令写的才算，
/// 否则提交没成功，列出来的是上一个提交。
fn commits_in(command: &str, text: &str) -> Vec<String> {
    let line = |found: regex::Captures| format!("{} {}", &found[1], clip(found[2].trim(), 120));
    let made: Vec<_> = COMMITTED.captures_iter(text).map(line).collect();
    if made.is_empty() {
        return LOGGED.captures_iter(text).filter(|found| command.contains(found[2].trim())).map(line).collect();
    }
    made
}

pub(crate) fn open(id: &str, agent: Option<&str>, json: bool) -> Result<String, CliError> {
    let (agent, spec, path, cwd) = locate(id, agent, json)?;
    let io_error = |error: io::Error| CliError::from_runtime(format!("cannot write the opened session: {error}"));
    let root = root()?;
    let work = Workdir::new(&root).map_err(io_error)?;
    let mut opened = organize(&spec, &path, &work.0).map_err(io_error)?;
    let cwd = cwd.map(|cwd| cwd.display().to_string()).unwrap_or_default();
    opened.head.insert(0, format!("{agent} {id} · {cwd}\nsession file: {}", path.display()));
    opened.head.extend(opened.sub_agents(&spec, &path, id));
    opened.head.extend(opened.links());
    fs::write(work.0.join("overview.md"), opened.overview(usize::MAX)).map_err(io_error)?;

    let name: String = format!("{agent}-{id}").chars().map(|c| if c.is_alphanumeric() || c == '-' { c } else { '_' }).collect();
    let dir = root.join(name);
    work.install(&dir).map_err(io_error)?;
    prune(&root, &dir);
    let text = opened.answer(&dir);
    if json {
        return Ok(json!({ "agent": agent, "session_id": id, "dir": dir, "text": text }).to_string());
    }
    Ok(text)
}

#[cfg(feature = "serve")]
fn root() -> Result<PathBuf, CliError> {
    let root = berth_core::platform::paths::opened_sessions_dir();
    berth_core::workspace_state::private_dir(&root).map_err(CliError::from_runtime)?;
    Ok(root)
}

#[cfg(not(feature = "serve"))]
fn root() -> Result<PathBuf, CliError> {
    Err(failure(EXIT_REJECTED, "unsupported", "this build of berth cannot open sessions".into(), false))
}

/// 写到一半的目录；没有装好就丢掉。
struct Workdir(PathBuf);

impl Workdir {
    fn new(root: &Path) -> io::Result<Self> {
        let dir = root.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("steps"))?;
        Ok(Self(dir))
    }

    /// 换掉同名的旧目录；同时有人在整理同一个会话时，后到的再试。
    fn install(&self, target: &Path) -> io::Result<()> {
        let mut result = Ok(());
        for _ in 0..3 {
            let old = self.0.with_extension("old");
            let replaced = fs::rename(target, &old).is_ok();
            result = fs::rename(&self.0, target);
            if replaced {
                let _ = fs::remove_dir_all(&old);
            }
            if result.is_ok() {
                break;
            }
        }
        result
    }
}

impl Drop for Workdir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// 只留最近整理的几个会话；一小时前没写完的临时目录也清掉。
fn prune(root: &Path, keep: &Path) {
    fn size(dir: &Path) -> u64 {
        fs::read_dir(dir).into_iter().flatten().flatten().fold(0, |total, entry| {
            total + entry.metadata().map_or(0, |meta| if meta.is_dir() { size(&entry.path()) } else { meta.len() })
        })
    }
    let mut dirs: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in fs::read_dir(root).into_iter().flatten().flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let (at, path) = (meta.modified().unwrap_or(SystemTime::UNIX_EPOCH), entry.path());
        if entry.file_name().to_string_lossy().starts_with(".tmp-") {
            if at.elapsed().is_ok_and(|age| age > Duration::from_secs(3600)) {
                let _ = fs::remove_dir_all(path);
            }
        } else if meta.is_dir() && path != keep {
            dirs.push((at, path));
        }
    }
    dirs.sort_by(|a, b| b.cmp(a));
    let mut total = size(keep);
    for (index, (_, path)) in dirs.into_iter().enumerate() {
        total += size(&path);
        if index + 1 >= KEEP_SESSIONS || total > KEEP_BYTES {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// 对话里的一段。
enum Piece {
    Said { who: Who, text: String, at: Option<i64> },
    Step(usize),
}

/// 一次调用做的事，照工具声明算。
#[derive(Default)]
struct Work {
    kind: String,
    files: Vec<String>,
    read: Vec<String>,
    /// 同样的命令写法相同，见 `digest::same_command`。
    command: Option<String>,
    tests: bool,
    /// 返回里写着出错原因。
    errors: bool,
    /// 放进对话的摘录。
    digest: String,
    /// 跑了 git commit。
    commits: Option<String>,
    /// 提交号与说明，见 `commits_in`。
    committed: Vec<String>,
}

#[derive(Default)]
struct Turn {
    /// 从第几段的第几行开始；没有内容的是 0。
    part: usize,
    line: usize,
    ask: String,
    answer: String,
    from: Option<i64>,
    to: Option<i64>,
    steps: Vec<usize>,
}

struct Opened {
    /// 目录开头的各段。
    head: Vec<String>,
    turns: Vec<Turn>,
    work: Vec<Work>,
    failed: Vec<Option<bool>>,
    /// 参数完全相同的上一次调用。
    repeats: Vec<Option<usize>>,
    /// 派给别的 Agent 的调用：编号、参数与返回。
    delegated: Vec<(usize, String)>,
    started: Option<i64>,
    parts: Vec<Part>,
}

/// 一段对话文件。
#[derive(Default)]
struct Part {
    text: String,
    turns: (usize, usize),
    steps: Option<(usize, usize)>,
}

/// 对话里不再切开的一块：一条发言，或一步的调用连同返回。
struct Block {
    turn: usize,
    step: Option<usize>,
    text: String,
}

fn part_name(n: usize) -> String {
    format!("dialogue-{n:02}.md")
}

/// 列步骤号；多了只列两头。
fn numbers(steps: &[usize]) -> String {
    let list = |steps: &[usize]| steps.iter().map(|n| format!("#{n}")).collect::<Vec<_>>().join(" ");
    match steps.len() {
        0..=12 => list(steps),
        many => format!("{} … {} ({many}×)", list(&steps[..8]), list(&steps[many - 3..])),
    }
}

fn step_file(dir: &Path, n: usize) -> PathBuf {
    dir.join(format!("steps/{n:04}.md"))
}

/// 一行说清一段话：去掉单独成行的标签与换行。
fn brief(text: &str, chars: usize) -> String {
    let tag = |line: &str| {
        line.strip_prefix('<').and_then(|rest| rest.strip_suffix('>')).is_some_and(|name| !name.contains(['<', '>']))
    };
    let words: Vec<&str> =
        text.lines().map(str::trim).filter(|line| !tag(line)).flat_map(str::split_whitespace).collect();
    clip(&words.join(" "), chars)
}

/// 顺着会话走一遍：每步随到随写，其余留着排版。
fn organize(spec: &SessionSpec, path: &Path, dir: &Path) -> io::Result<Opened> {
    let mut pieces: Vec<Piece> = Vec::new();
    let mut work: Vec<Work> = Vec::new();
    let mut undeclared: BTreeMap<String, usize> = BTreeMap::new();
    let mut delegated: Vec<(usize, String)> = Vec::new();
    let mut bytes = 0;
    let mut notes = 0;
    let mut written = Ok(());
    let (steps, coverage) = walk(spec, path, |seen| {
        let mut save = |file: PathBuf, text: &str| {
            let append = || fs::File::options().create(true).append(true).open(file)?.write_all(text.as_bytes());
            if written.is_ok() {
                written = append();
            }
        };
        match seen {
            Seen::Said { who, text, at } => {
                bytes += text.len();
                let mut text = text.to_owned();
                // 摘要说的是前面已经有的内容；只有前面什么都没有时它才是唯一的来源。
                let aside = match who {
                    Who::User | Who::Agent => false,
                    Who::Note => text.chars().count() > NOTE_CHARS,
                    Who::Summary => {
                        text.chars().count() > NOTE_CHARS
                            && pieces.iter().any(|piece| matches!(piece, Piece::Said { who: Who::User | Who::Agent, .. }))
                    }
                };
                if aside {
                    notes += 1;
                    let file = format!("notes/{notes:04}.md");
                    if notes == 1 {
                        let _ = fs::create_dir_all(dir.join("notes"));
                    }
                    save(dir.join(&file), &format!("{NOTICE}\n\n{text}\n"));
                    text = format!("{} [full text: {file}]", brief(&text, 200));
                }
                pieces.push(Piece::Said { who, text, at });
            }
            Seen::Call { step, name, arguments } => {
                let readable = readable_args(arguments);
                bytes += readable.len();
                let detail = tool_detail(&spec.tools, name, Some(&Value::String(arguments.to_owned())));
                let file = format!("steps/{:04}.md", step.n);
                let mut done = Work { digest: digest::call(detail.as_ref(), &readable, &step.line, &file), ..Work::default() };
                match detail {
                    Some(detail) => {
                        done.kind = detail.kind.clone();
                        done.command = digest::same_command(&detail.commands);
                        done.tests = detail.commands.iter().any(|command| digest::runs_tests(command));
                        done.commits = detail.commands.iter().find(|command| COMMIT.is_match(command)).cloned();
                        if detail.kind == "delegate" {
                            delegated.push((step.n, clip(&readable, DELEGATE_BYTES)));
                        }
                        if detail.kind == "edit" || !detail.patches.is_empty() {
                            done.files = detail.paths;
                        } else if detail.kind == "read" {
                            done.read = detail.paths;
                        }
                    }
                    None => *undeclared.entry(name.to_owned()).or_default() += 1,
                }
                work.push(done);
                let text = format!("{NOTICE}\nstep {} · {name}\n\narguments:\n{readable}\n", step.n);
                save(step_file(dir, step.n), &text);
                pieces.push(Piece::Step(step.n));
            }
            Seen::Result { step, text } => {
                bytes += text.len();
                let done = &mut work[step.n - 1];
                if let Some(command) = &done.commits {
                    done.committed.extend(commits_in(command, text));
                }
                if let Some((_, known)) = delegated.iter_mut().rev().find(|(n, _)| *n == step.n) {
                    known.push('\n');
                    known.push_str(&clip(text, DELEGATE_BYTES));
                }
                let (shown, errors) = digest::result(&done.kind, step.failed, text, &format!("steps/{:04}.md", step.n));
                done.errors |= errors;
                if !shown.is_empty() {
                    // 一次调用分很多条返回时，摘录也有上限。
                    let shown = if done.digest.len() > 3 * DIGEST_BYTES { "[… more output]".to_owned() } else { shown };
                    done.digest += &format!("\n=>\n{shown}");
                }
                let failed = if step.failed == Some(true) { " (FAILED)" } else { "" };
                save(step_file(dir, step.n), &format!("\nresult{failed}:\n{text}\n"));
            }
        }
    });
    written?;
    let links = same_commands(&work, &steps);
    let whole = bytes <= INLINE_BYTES;
    let mut blocks: Vec<Block> = Vec::new();
    let mut turns = vec![Turn::default()];
    let (mut started, mut ended) = (None, None);
    for piece in &pieces {
        let at = match piece {
            Piece::Said { at, .. } => *at,
            Piece::Step(n) => steps[n - 1].at,
        };
        started = started.or(at);
        ended = at.or(ended);
        let time = at.map_or_else(String::new, |at| clock(at, " · %H:%M:%S"));
        if let Piece::Said { who: Who::User, text, .. } = piece {
            turns.push(Turn { ask: brief(text, 300), ..Turn::default() });
        }
        let n = turns.len() - 1;
        let turn = &mut turns[n];
        turn.from = turn.from.or(at);
        turn.to = at.or(turn.to);
        let mut step = None;
        let text = match piece {
            Piece::Said { who: Who::User, text, .. } => {
                let day = at.map_or_else(String::new, |at| clock(at, " · %Y-%m-%d %H:%M:%S"));
                format!("\n## turn {n} · user{day}\n{text}\n")
            }
            Piece::Said { who: Who::Agent, text, .. } => {
                turn.answer = brief(text, 400);
                format!("\n**agent**{time}\n{text}\n")
            }
            Piece::Said { who: Who::Summary, text, .. } => {
                let text = if text.is_empty() { "the summary was not recorded" } else { text };
                format!("\n[context compacted here; what follows was written with only this summary] {text}\n")
            }
            Piece::Said { who: Who::Note, text, .. } => format!("[note, not from the user] {text}"),
            Piece::Step(n) => {
                turn.steps.push(*n);
                step = Some(*n);
                let body = if whole {
                    fs::read_to_string(step_file(dir, *n))?.lines().skip(3).collect::<Vec<_>>().join("\n")
                } else {
                    std::mem::take(&mut work[n - 1].digest)
                };
                // 命令、改动写在下面时，步骤行只留工具名，不写两遍。
                let own = !body.is_empty() && !body.starts_with("\n=>");
                let mut text = steps[n - 1].heading(!own || whole);
                text.extend(links.get(n).map(|link| format!(" [{link}]")));
                for line in body.trim_matches('\n').lines() {
                    text += &format!("\n  {line}");
                }
                text
            }
        };
        blocks.push(Block { turn: n, step, text: text + "\n" });
    }
    let parts = split(&blocks, &mut turns, &work);
    for (index, part) in parts.iter().enumerate() {
        fs::write(dir.join(part_name(index + 1)), &part.text)?;
    }

    let compacted = pieces.iter().filter(|piece| matches!(piece, Piece::Said { who: Who::Summary, .. })).count();
    let failures = steps.iter().filter(|step| step.failed == Some(true)).count();
    let mut facts = vec![format!("{} turns", turns.len() - 1), format!("{} tool calls", steps.len())];
    facts.push(format!("{failures} failed"));
    if compacted > 0 {
        facts.push(format!("context compacted {compacted}×"));
    }
    if let Some((from, to)) = started.zip(ended) {
        facts.push(format!("{} – {}", clock(from, "%Y-%m-%d %H:%M"), clock(to, "%Y-%m-%d %H:%M")));
    }
    Ok(Opened {
        head: vec![facts.join(" · "), missing(spec, path, &coverage, &steps, &undeclared)],
        turns,
        failed: steps.iter().map(|step| step.failed).collect(),
        repeats: steps.iter().map(|step| step.repeats).collect(),
        work,
        delegated,
        started,
        parts,
    })
}

/// 同一条命令前后几次的结果：先失败后成功，或又失败。没记成败的不说。
fn same_commands(work: &[Work], steps: &[Step]) -> BTreeMap<usize, String> {
    let mut runs: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (index, done) in work.iter().enumerate() {
        if let Some(command) = &done.command {
            runs.entry(command).or_default().push(index + 1);
        }
    }
    let mut links = BTreeMap::new();
    for runs in runs.values() {
        for pair in runs.windows(2) {
            let [before, after] = [pair[0], pair[1]];
            match (steps[before - 1].failed, steps[after - 1].failed) {
                (Some(true), Some(false)) => {
                    links.insert(before, format!("the same command succeeded later in #{after}"));
                    links.insert(after, format!("the same command failed before in #{before}"));
                }
                (Some(true), Some(true)) => {
                    links.insert(before, format!("the same command failed again in #{after}"));
                }
                _ => {}
            }
        }
    }
    links
}

/// 把各块装进一段一段的文件：尽量整轮放在一起，一轮太长时只在两块之间断开。每段开头写明接着什么。
fn split(blocks: &[Block], turns: &mut [Turn], work: &[Work]) -> Vec<Part> {
    let mut size = vec![(0, 0); turns.len()];
    let lines = |text: &str| text.matches('\n').count();
    for block in blocks {
        size[block.turn].0 += block.text.len();
        size[block.turn].1 += lines(&block.text);
    }
    let fits = |bytes: usize, count: usize| bytes <= PART_BYTES && count <= PART_LINES;
    let mut ranges: Vec<std::ops::Range<usize>> = Vec::new();
    let (mut start, mut bytes, mut count) = (0, 0, 0);
    for (index, block) in blocks.iter().enumerate() {
        let new_turn = index == 0 || blocks[index - 1].turn != block.turn;
        let turn = size[block.turn];
        // 新的一轮放不下时换一段；它自己就超过一段的，前面还空着一大半就接着放。
        let early = new_turn && !fits(bytes + turn.0, count + turn.1) && (fits(turn.0, turn.1) || bytes > PART_BYTES / 2);
        if index > start && (early || !fits(bytes + block.text.len(), count + lines(&block.text))) {
            ranges.push(start..index);
            (start, bytes, count) = (index, 0, 0);
        }
        bytes += block.text.len();
        count += lines(&block.text);
    }
    if start < blocks.len() {
        ranges.push(start..blocks.len());
    }

    let total = ranges.len();
    let mut parts = Vec::new();
    for (index, range) in ranges.into_iter().enumerate() {
        let here = &blocks[range.clone()];
        let mut part = Part { turns: (here[0].turn, here[here.len() - 1].turn), ..Part::default() };
        let mut numbered = here.iter().filter_map(|block| block.step);
        part.steps = numbered.next().map(|first| (first, numbered.next_back().unwrap_or(first)));
        part.text = format!("{NOTICE}\n{}{}\n", part_name(index + 1), part.covers(total));
        if index > 0 {
            part.text += &before(&blocks[..range.start], here[0].turn, turns, work);
        }
        for block in here {
            let turn = &mut turns[block.turn];
            if turn.line == 0 {
                // 一轮的正文前空一行。
                (turn.part, turn.line) = (index + 1, lines(&part.text) + 1 + usize::from(block.text.starts_with('\n')));
            }
            part.text += &block.text;
        }
        part.text += &after(index + 1, total, &blocks[range.end..]);
        parts.push(part);
    }
    parts
}

/// 前情，两行以内：上一轮说到哪；从一轮中间断开的，这一轮要什么、前面做了哪些。
fn before(earlier: &[Block], turn: usize, turns: &[Turn], work: &[Work]) -> String {
    let steps: Vec<usize> = earlier.iter().filter(|block| block.turn == turn).filter_map(|block| block.step).collect();
    let mut out = String::from("Before this part: ");
    if earlier.last().is_some_and(|block| block.turn == turn) {
        out += &format!("turn {turn} is under way, asked: {}", clip(&turns[turn].ask, 200));
        if let Some((first, last)) = steps.first().zip(steps.last()) {
            out += &format!(" · its steps {first}–{last} are in earlier parts");
        }
    } else if turn > 0 {
        let last = &turns[turn - 1];
        out += &format!("turn {} asked: {} → {}", turn - 1, clip(&last.ask, 150), clip(&last.answer, 200));
    }
    let done = earlier.iter().filter_map(|block| block.step).map(|n| &work[n - 1]);
    let commits: Vec<&str> = done.flat_map(|done| &done.committed).filter_map(|commit| commit.split(' ').next()).collect();
    if !commits.is_empty() {
        out += &format!(" · commits so far: {}", commits.join(" "));
    }
    out + "\n"
}

/// 段尾写明后面还有什么：只读到这里就下结论时，看得见自己没读哪些。
fn after(n: usize, total: usize, later: &[Block]) -> String {
    if total == 1 {
        return String::new();
    }
    if n == total {
        return format!("\n[end of the session, part {n} of {total}]\n");
    }
    let mut steps = later.iter().filter_map(|block| block.step);
    let steps = steps.next().map_or_else(String::new, |first| format!(", steps {first}–{}", steps.next_back().unwrap_or(first)));
    let rest = if n + 1 == total { part_name(total) } else { format!("{} to {}", part_name(n + 1), part_name(total)) };
    format!("\n[end of part {n} of {total}; not shown here: {rest}{steps}]\n")
}

impl Part {
    fn covers(&self, total: usize) -> String {
        let span = |name: &str, (from, to): (usize, usize)| {
            if from == to { format!(" · {name} {from}") } else { format!(" · {name}s {from}–{to}") }
        };
        let steps = self.steps.map_or_else(String::new, |steps| span("step", steps));
        format!(" of {total}{}{steps}", span("turn", self.turns))
    }
}

/// 没读全、没记下来的地方。
fn missing(
    spec: &SessionSpec,
    path: &Path,
    coverage: &Coverage,
    steps: &[Step],
    undeclared: &BTreeMap<String, usize>,
) -> String {
    let counts = |counts: &BTreeMap<String, usize>| {
        let mut counts: Vec<_> = counts.iter().collect();
        counts.sort_by_key(|(_, count)| std::cmp::Reverse(**count));
        let shown: Vec<_> = counts.iter().take(20).map(|(name, count)| format!("{name} ×{count}")).collect();
        let more = counts.len().saturating_sub(20);
        shown.join(", ") + &if more > 0 { format!(", and {more} more kinds") } else { String::new() }
    };
    let mut lines = Vec::new();
    if coverage.unreadable {
        lines.push("the session file could not be read: too large, or not in the declared format".to_owned());
    }
    if coverage.bad_lines > 0 {
        lines.push(format!("{} damaged lines skipped", coverage.bad_lines));
    }
    if coverage.long_lines > 0 {
        lines.push(format!("{} lines over 16 MB skipped", coverage.long_lines));
    }
    if coverage.unfinished {
        lines.push("the last line is still being written; open again later for the rest".to_owned());
    }
    if !coverage.unknown.is_empty() {
        lines.push(format!("records Berth does not recognize: {}", counts(&coverage.unknown)));
    }
    if let Some(file) = &coverage.missing_file {
        lines.push(format!("{file} is missing, so this was read from the session file, which may be cut short"));
    }
    if coverage.inherited > 0 {
        let from = parent(spec, path).unwrap_or_else(|| "its parent".to_owned());
        lines.push(format!("{} records copied from {from} left out; open that session for them", coverage.inherited));
    }
    let returned = steps.iter().filter(|step| step.bytes.is_some());
    let unmarked = returned.clone().filter(|step| step.failed.is_none()).count();
    if unmarked > 0 && unmarked == returned.count() {
        lines.push("this agent does not record which calls failed; read the results to tell".to_owned());
    } else if unmarked > 0 {
        lines.push(format!("{unmarked} calls carry no success or failure mark"));
    }
    let silent = steps.iter().filter(|step| step.bytes.is_none()).count();
    if silent > 0 {
        lines.push(format!("{silent} calls have no recorded result"));
    }
    if !undeclared.is_empty() {
        lines.push(format!("tools of unknown purpose (files they changed are not listed): {}", counts(undeclared)));
    }
    if !coverage.omitted.is_empty() {
        lines.push(format!("left out on purpose: {}", counts(&coverage.omitted)));
    }
    lines.push("changed files come from editing tools only; files changed by shell commands are not listed".to_owned());
    format!("Not covered:\n- {}", lines.join("\n- "))
}

impl Opened {
    fn sub_agents(&self, spec: &SessionSpec, path: &Path, id: &str) -> Option<String> {
        let mut lines = Vec::new();
        let own = file_id(path);
        let above = parent(spec, path);
        lines.extend(above.iter().map(|parent| format!("- started by session {parent}")));
        let sent = children(spec, path, &[id.to_owned(), own], self.started.unwrap_or(0).max(0) as u64);
        if !sent.is_empty() {
            let mut open: Vec<&(usize, String)> = self.delegated.iter().collect();
            for child in sent {
                let step = open.iter().position(|(_, text)| mentions(text, &child)).map(|index| open.remove(index).0);
                let name = child.name.map(|name| format!(" ({name})")).unwrap_or_default();
                let step = step.map_or_else(|| "step not recorded".to_owned(), |n| format!("step #{n}"));
                lines.push(format!("- {step} → session {}{name}", child.id));
            }
        } else {
            for (n, text) in &self.delegated {
                let found = sessions_named_in(spec, text, id);
                // 向主会话汇报时也会写到它的 id。
                lines.extend(found.iter().filter(|child| Some(&child.id) != above.as_ref()).map(|child| format!("- step #{n} → session {}", child.id)));
            }
        }
        (!lines.is_empty()).then(|| format!("Sub-agent sessions (open them the same way):\n{}", lines.join("\n")))
    }

    fn turn(&self, n: usize, turn: &Turn) -> String {
        let mut out = format!("### turn {n}");
        if let Some((from, to)) = turn.from.zip(turn.to) {
            out += &clock(from, " · %m-%d %H:%M");
            let seconds = (to - from) / 1000;
            out += &if seconds >= 60 { format!(" · {}m", seconds / 60) } else { format!(" · {seconds}s") };
        }
        if let Some((first, last)) = turn.steps.first().zip(turn.steps.last()) {
            out += &format!(" · steps {first}–{last}");
        }
        if self.parts.len() > 1 {
            out += &format!(" · {} line {}", part_name(turn.part), turn.line);
        }
        let mut field = |name: &str, text: String| {
            if !text.is_empty() {
                out += &format!("\n{name}: {text}");
            }
        };
        field("asked", turn.ask.clone());
        // 失败的编辑没有改成。
        let failed: Vec<_> = turn.steps.iter().copied().filter(|n| self.failed[n - 1] == Some(true)).collect();
        let mut files: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
        let mut commits = Vec::new();
        for n in &turn.steps {
            let work = &self.work[n - 1];
            for file in work.files.iter().filter(|_| self.failed[n - 1] != Some(true)) {
                files.entry(file).or_default().push(*n);
            }
            commits.extend(work.committed.iter().map(|commit| format!("{commit} (step {n})")));
            if work.commits.is_some() && work.committed.is_empty() {
                commits.push(format!("git commit ran in #{n}; its output does not name the commit, see the step"));
            }
        }
        let files: Vec<_> = files
            .into_iter()
            .map(|(file, steps)| match steps[..] {
                [only] => format!("{file} (#{only})"),
                [first, .., last] => format!("{file} (#{first}…#{last}, {}×)", steps.len()),
                [] => file.to_owned(),
            })
            .collect();
        field("changed", files.join(", "));
        field("commits", commits.join("; "));
        field("failed", numbers(&failed));
        field("since the last edit", self.after_edit(&turn.steps));
        field("last reply", turn.answer.clone());
        out
    }

    /// 这一轮最后一次用编辑工具改完之后跑了什么；没改过就是空。
    fn after_edit(&self, steps: &[usize]) -> String {
        let edited = |n: &usize| !self.work[n - 1].files.is_empty() && self.failed[n - 1] != Some(true);
        let Some(at) = steps.iter().rposition(edited) else { return String::new() };
        let ran: Vec<usize> = steps[at + 1..].iter().copied().filter(|n| self.work[n - 1].command.is_some()).collect();
        let tests: Vec<_> = ran
            .iter()
            .filter(|n| self.work[**n - 1].tests)
            .map(|n| {
                let mark = match self.failed[n - 1] {
                    Some(true) => "failed",
                    Some(false) if self.work[n - 1].errors => "marked ok, but its output has error lines",
                    Some(false) => "marked ok",
                    None => "no success or failure mark",
                };
                format!("#{n} ({mark})")
            })
            .collect();
        let edit = steps[at];
        if ran.is_empty() {
            format!("#{edit}; no command was run after it in this turn")
        } else if tests.is_empty() {
            format!("#{edit}; commands run: {}; none is a recognized test command", numbers(&ran))
        } else {
            format!("#{edit}; tests run: {}", tests.join(", "))
        }
    }

    /// 从记录直接算出来的关联。
    fn links(&self) -> Option<String> {
        let mut lines = Vec::new();
        let pick = |test: &dyn Fn(usize) -> bool| (1..=self.work.len()).filter(|n| test(*n)).collect::<Vec<_>>();
        let hidden = pick(&|n| self.failed[n - 1] != Some(true) && self.work[n - 1].errors);
        if !hidden.is_empty() {
            lines.push(format!("not marked failed, but the output has error lines: {}", numbers(&hidden)));
        }
        let mut last: BTreeMap<&str, usize> = BTreeMap::new();
        for (index, work) in self.work.iter().enumerate() {
            last.extend(work.command.as_deref().map(|command| (command, index + 1)));
        }
        let never: Vec<usize> = last.into_values().filter(|n| self.failed[n - 1] == Some(true)).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
        if !never.is_empty() {
            lines.push(format!("failed, and the same command was not run again: {}", numbers(&never)));
        }
        let mut chains: Vec<Vec<usize>> = Vec::new();
        for (index, earlier) in self.repeats.iter().enumerate() {
            let Some(earlier) = earlier else { continue };
            match chains.iter_mut().find(|chain| chain.last() == Some(earlier)) {
                Some(chain) => chain.push(index + 1),
                None => chains.push(vec![*earlier, index + 1]),
            }
        }
        chains.sort_by_key(|chain| std::cmp::Reverse(chain.len()));
        let more = chains.len().saturating_sub(LINKED);
        let shown: Vec<_> = chains.iter().take(LINKED).map(|chain| numbers(chain).replace(' ', "=")).collect();
        if !shown.is_empty() {
            let more = if more > 0 { format!(", and {more} more") } else { String::new() };
            lines.push(format!("identical calls: {}{more}", shown.join(", ")));
        }
        let mut files: BTreeMap<&str, (Vec<usize>, Vec<usize>)> = BTreeMap::new();
        for (index, work) in self.work.iter().enumerate().filter(|(index, _)| self.failed[*index] != Some(true)) {
            work.read.iter().for_each(|file| files.entry(file).or_default().0.push(index + 1));
            work.files.iter().for_each(|file| files.entry(file).or_default().1.push(index + 1));
        }
        let mut files: Vec<_> = files.into_iter().filter(|(_, (_, changed))| !changed.is_empty()).collect();
        files.sort_by_key(|(_, (read, changed))| std::cmp::Reverse(read.len() + changed.len()));
        let more = files.len().saturating_sub(LINKED);
        for (file, (read, changed)) in files.into_iter().take(LINKED) {
            let read = if read.is_empty() { String::new() } else { format!("read {}; ", numbers(&read)) };
            lines.push(format!("{file}: {read}changed {}", numbers(&changed)));
        }
        if more > 0 {
            lines.push(format!("{more} more changed files are listed under their turns"));
        }
        (!lines.is_empty()).then(|| format!("Links between steps:\n- {}", lines.join("\n- ")))
    }

    /// 目录；超过 `limit` 就停在那一轮，说明从哪接着看。最后一轮总在：会话停在哪往往最要紧。
    fn overview(&self, limit: usize) -> String {
        let mut out = format!("{NOTICE}\n{}\n", self.head.join("\n\n"));
        let turns: Vec<_> = self.turns.iter().enumerate().filter(|(_, turn)| turn.line > 0).collect();
        let last = turns.last().map_or_else(String::new, |(n, turn)| self.turn(*n, turn));
        for (index, (n, turn)) in turns.iter().enumerate() {
            let text = self.turn(*n, turn);
            let left = turns.len() - index - 1;
            if left > 0 && (out.len() + text.len()).saturating_add(last.len()) > limit {
                let line = out.matches('\n').count() + 2;
                out += &format!("\n[{left} more turns: overview.md from line {line}]\n\n{last}\n");
                break;
            }
            out += &format!("\n{text}\n");
        }
        out
    }

    /// 返回给 Agent 的：放得下就是整个会话，放不下是目录加各段文件。
    fn answer(&self, dir: &Path) -> String {
        let said: usize = self.parts.iter().map(|part| part.text.len()).sum();
        let head = self.head.join("\n\n");
        if head.len() + said <= INLINE_BYTES + 1024 {
            let how = "How to read: this is the whole session. Where a call says something was left out, the full text is in the file it names; open one only if the answer depends on it.";
            let text: Vec<_> = self.parts.iter().map(|part| part.text.split_once('\n').map_or("", |(_, text)| text)).collect();
            return format!("{NOTICE}\n{how}\nFiles are in {}\n\n{head}\n\n{}", dir.display(), text.join("\n"));
        }
        let mut files = format!("Files in {}\n- overview.md: everything below, complete\n", dir.display());
        for (index, part) in self.parts.iter().enumerate() {
            let kb = part.text.len().div_ceil(1024);
            files += &format!("- {} ({kb} KB){}\n", part_name(index + 1), part.covers(self.parts.len()));
        }
        files += "- steps/0001.md …: full arguments and result of each call, by number\n";
        let how = format!(
            "How to read: this index, then the dialogue files ({} KB in all), several at once. To review the session read every one; for one question, the ones its turns are in, and say which you did not read. Each call there already carries its change, command, result and errors, so claims can be checked while reading. Open a steps/ file only when a \"left out\" note hides something the answer depends on.",
            said.div_ceil(1024)
        );
        self.overview(INDEX_BYTES).replacen(NOTICE, &format!("{NOTICE}\n{how}"), 1) + "\n" + &files
    }
}

/// 派活那一步提到了这个子会话：完整 id、去掉前缀的 id、派活时起的名字，或交给它的第一句话。
fn mentions(text: &str, child: &Child) -> bool {
    let bare = child.id.split_once(['-', '_']).map(|(_, rest)| rest).filter(|rest| rest.len() >= 8);
    text.contains(&child.id)
        || bare.is_some_and(|bare| text.contains(bare))
        || child.name.as_ref().is_some_and(|name| text.contains(name.as_str()))
        || child.asked.as_ref().is_some_and(|asked| text.contains(asked.as_str()))
}

#[cfg(test)]
mod tests {
    use berth_tool_core::session_files::find_session;

    use super::*;

    const REPO: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../..");

    /// 每个声明了 `sessions.json` 的插件都要有一份样例，讲同一件事：列目录、改 a.txt、压缩一次、用户再说一句、
    /// 提交、一条失败的命令、派一个子 Agent、收尾。新增 Agent 只加声明和样例，不改这里。
    #[test]
    fn every_declared_agent_reads_completely() {
        let mut agents = 0;
        // 只看进了 git 的：目录里可能还放着用户自用的插件。
        let listed = std::process::Command::new("git").args(["-C", REPO, "ls-files", "plugins/*/sessions.json"]).output().unwrap();
        for file in String::from_utf8(listed.stdout).unwrap().lines() {
            let text = fs::read_to_string(Path::new(REPO).join(file)).unwrap();
            let agent = file.split('/').nth(1).unwrap().to_owned();
            agents += 1;
            let mut spec: Value = serde_json::from_str(&text).unwrap();
            let sample = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/sessions").join(&agent);
            assert!(sample.is_dir(), "{agent}: add a sample session under {}", sample.display());
            spec["path"] = json!(sample);
            if spec.get("sessionIndex").is_some() {
                spec["sessionIndex"]["path"] = json!(sample.join("index.db"));
            }
            let spec: SessionSpec = serde_json::from_value(spec).unwrap();
            let (path, _) = find_session(&spec, "main-0001").unwrap_or_else(|| panic!("{agent}: main session not found"));
            let dir = tempfile::tempdir().unwrap();
            fs::create_dir(dir.path().join("steps")).unwrap();
            let mut opened = organize(&spec, &path, dir.path()).unwrap();
            opened.head.extend(opened.sub_agents(&spec, &path, "main-0001"));
            opened.head.extend(opened.links());
            let (overview, full) = (opened.overview(usize::MAX), opened.answer(dir.path()));
            let context = format!("{agent}\n{overview}\n----\n{full}");

            // 只有用户说的算一轮；注入、通知、摘要都不算。
            let asked: Vec<_> = opened.turns[1..].iter().map(|turn| turn.ask.as_str()).collect();
            assert_eq!(asked.len(), 2, "{context}");
            assert!(asked[0].contains("把 a.txt 的 1 改成 2") && asked[1].contains("再提交一次"), "{context}");
            assert_eq!(opened.turns[2].answer, "改好了", "{context}");
            // 工具调用、返回、改动的文件、提交与失败。
            assert_eq!(opened.turns[1].steps, [1, 2], "{context}");
            assert!(overview.contains("changed: /tmp/p/a.txt (#2)"), "{context}");
            assert!(overview.contains("commits: 1a2b3c4 改成2 (step 3)") && overview.contains("failed: #4"), "{context}");
            for (step, result) in [(1, "a.txt"), (3, "[dev 1a2b3c4] 改成2"), (4, "No such file")] {
                let text = fs::read_to_string(step_file(dir.path(), step)).unwrap();
                assert!(text.split("\nresult").nth(1).is_some_and(|text| text.contains(result)), "{step}: {text}\n{context}");
            }
            // 压缩点标在原处，前面的内容还在。
            assert!(overview.contains("context compacted 1×"), "{context}");
            let compacted = full.find("[context compacted here").unwrap();
            assert!(full.find("把 a.txt").unwrap() < compacted && compacted < full.find("再提交一次").unwrap(), "{context}");
            // 派过子 Agent 的，给出能再打开的 id。
            if fs::read_to_string(step_file(dir.path(), 5)).is_ok() {
                let child = overview.split("- step #5 → session ").nth(1).unwrap_or_else(|| panic!("{context}"));
                let child = child.split_whitespace().next().unwrap();
                let (path, _) = find_session(&spec, child).unwrap_or_else(|| panic!("{agent}: cannot open {child}"));
                let dir = tempfile::tempdir().unwrap();
                fs::create_dir(dir.path().join("steps")).unwrap();
                // `find` 靠这条把它归到主会话。
                if spec.log.children.is_some() {
                    assert_eq!(parent(&spec, &path).as_deref(), Some("main-0001"), "{agent}");
                }
                let child = organize(&spec, &path, dir.path()).unwrap();
                // 从父会话照抄来的历史不算它的。
                assert_eq!(child.turns.len(), 2, "{agent}: {}", child.overview(usize::MAX));
                assert!(child.turns[1].ask.contains("检查 a.txt"), "{agent}");
            }
            assert!(!overview.contains("does not recognize") && !overview.contains("unknown purpose"), "{context}");
        }
        assert!(agents >= 6);
    }

    /// 用 pi 的真实声明整理一段自编的会话：每步是工具、参数、返回、成败标记（`None` 是没记）。
    enum Line<'a> {
        Said(&'a str, String),
        Step(&'a str, Value, String, Option<bool>),
    }

    fn arrange(lines: Vec<Line>) -> (tempfile::TempDir, Opened) {
        let mut spec: Value = serde_json::from_str(&fs::read_to_string(Path::new(REPO).join("plugins/pi/sessions.json")).unwrap()).unwrap();
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("steps")).unwrap();
        spec["path"] = json!(dir.path());
        let mut rows = vec![json!({ "type": "session", "id": "s1", "cwd": "/p" })];
        for (n, line) in lines.into_iter().enumerate() {
            match line {
                Line::Said(role, text) => rows.push(json!({ "type": "message", "message": { "role": role, "content": [{ "type": "text", "text": text }] } })),
                Line::Step(name, arguments, text, failed) => {
                    rows.push(json!({ "type": "message", "message": { "role": "assistant",
                        "content": [{ "type": "toolCall", "id": format!("c{n}"), "name": name, "arguments": arguments }] } }));
                    let mut result = json!({ "role": "toolResult", "toolCallId": format!("c{n}"), "content": [{ "type": "text", "text": text }] });
                    if let Some(failed) = failed {
                        result["isError"] = json!(failed);
                    }
                    rows.push(json!({ "type": "message", "message": result }));
                }
            }
        }
        let path = dir.path().join("x_s1.jsonl");
        fs::write(&path, rows.iter().map(|row| format!("{row}\n")).collect::<String>()).unwrap();
        let mut opened = organize(&serde_json::from_value(spec).unwrap(), &path, dir.path()).unwrap();
        opened.head.extend(opened.links());
        (dir, opened)
    }

    fn bash(command: &str, output: &str, failed: Option<bool>) -> Line<'static> {
        Line::Step("bash", json!({ "command": command }), output.into(), failed)
    }

    fn edit(path: &str) -> Line<'static> {
        Line::Step("edit", json!({ "path": path, "edits": [{ "oldText": "a", "newText": "b" }] }), "ok".into(), Some(false))
    }

    /// 每段都能一次读完；一轮太长时在两步之间断开，调用和它的返回总在同一段；段首说清接着什么。
    #[test]
    fn long_sessions_split_between_steps_and_each_part_says_what_came_before() {
        let long = |n: usize| (0..80).map(|line| format!("out {n} line {line}\n")).collect::<String>();
        let mut lines = vec![Line::Said("user", "短的一轮".into()), Line::Said("assistant", "短的做完了".into())];
        lines.push(Line::Said("user", "很长的一轮".into()));
        lines.extend((0..200).map(|n| bash(&format!("run --item={n}; true"), &format!("begin-{n}\n{}end-{n}", long(n)), Some(false))));
        lines.push(Line::Said("assistant", "长的做完了".into()));
        lines.push(Line::Said("user", "最后一轮".into()));
        lines.push(Line::Said("assistant", format!("超长发言{}", "字".repeat(PART_BYTES))));
        lines.push(Line::Said("user", "再问一句".into()));
        let (dir, opened) = arrange(lines);
        let parts: Vec<_> = (1..=opened.parts.len()).map(|n| fs::read_to_string(dir.path().join(part_name(n))).unwrap()).collect();
        assert!(parts.len() >= 4, "{}", parts.len());
        for part in parts.iter().filter(|part| !part.contains("超长发言")) {
            assert!(part.len() <= PART_BYTES + 1500 && part.lines().count() <= PART_LINES + 5, "{} B, {} lines", part.len(), part.lines().count());
        }
        for n in 0..200 {
            let holder: Vec<_> = parts.iter().filter(|part| part.contains(&format!("run --item={n}; "))).collect();
            assert_eq!(holder.len(), 1, "step {n}");
            assert!(holder[0].contains(&format!("begin-{n}\n")) && holder[0].contains(&format!("end-{n}\n")), "step {n} is cut");
        }
        // 从一轮中间接着读的，段首写着这一轮要什么、前面到第几步。
        let middle = parts[1].lines().nth(2).unwrap();
        assert!(middle.starts_with("Before this part: turn 2 is under way, asked: 很长的一轮 · its steps 1–"), "{middle}");
        assert!(parts[1].lines().nth(1).unwrap().starts_with(&format!("dialogue-02.md of {} · turn 2 · steps ", parts.len())), "{}", parts[1]);
        let last = parts.last().unwrap();
        assert!(last.contains("Before this part: turn 3 asked: 最后一轮 → 超长发言"), "{}", &last[..400]);
        assert!(parts.concat().contains(&"字".repeat(PART_BYTES)), "发言不删减");
        let last = parts.len();
        assert!(parts[0].contains(&format!("[end of part 1 of {last}; not shown here: dialogue-02.md to {}, steps ", part_name(last))), "{}", parts[0]);
        assert!(parts[last - 1].ends_with(&format!("[end of the session, part {last} of {last}]\n")), "{}", parts[last - 1]);
        // 目录里写的段号与行号指着那一轮的开头，清单列全每一段。
        for (n, turn) in opened.turns.iter().enumerate().skip(1) {
            assert!(parts[turn.part - 1].lines().nth(turn.line - 1).unwrap().starts_with(&format!("## turn {n} ")), "turn {n}");
        }
        let index = opened.answer(dir.path());
        assert!((1..=parts.len()).all(|n| index.contains(&format!("- {} (", part_name(n)))), "{index}");
        // 省掉的写着多少、在哪；那个文件里是全的。
        assert!(parts.concat().contains("left out: steps/0008.md]"));
        assert!(fs::read_to_string(step_file(dir.path(), 8)).unwrap().contains(&long(7)));
    }

    /// 步骤之间的关联只写记录里算得出来的；没记成败的不说成败。
    #[test]
    fn links_state_only_what_the_record_shows() {
        let read = |path: &str| Line::Step("read", json!({ "path": path }), "text".into(), Some(false));
        let (dir, opened) = arrange(vec![
            Line::Said("user", "一".into()),
            read("/p/a.rs"),
            edit("/p/a.rs"),
            bash("cargo test -p a", "error: boom", Some(true)),
            edit("/p/a.rs"),
            bash("cargo  test -p a", "test result: ok. 3 passed; 0 failed", Some(false)),
            bash("cargo test | tail", "thread 'x' panicked at a.rs:1:1:\nboom", Some(false)),
            Line::Said("user", "二".into()),
            edit("/p/b.rs"),
            bash("make deploy", "no rule", Some(true)),
            Line::Said("user", "三".into()),
            bash("cargo test", "", Some(false)),
            edit("/p/b.rs"),
            read("/p/a.rs"),
            Line::Said("user", "四".into()),
            bash("ls", "x", None),
            bash("ls", "x", None),
        ]);
        let overview = opened.overview(usize::MAX);
        let has = |text: &str| assert!(overview.contains(text), "missing: {text}\n{overview}");
        has("- /p/a.rs: read #1 #11; changed #2 #4\n");
        has("- not marked failed, but the output has error lines: #6\n");
        has("- failed, and the same command was not run again: #8\n");
        has("- identical calls: ");
        has("#12=#13");
        has("since the last edit: #4; tests run: #5 (marked ok), #6 (marked ok, but its output has error lines)\n");
        has("since the last edit: #7; commands run: #8; none is a recognized test command\n");
        has("since the last edit: #10; no command was run after it in this turn\n");
        // 没改过代码的一轮不写这一行；没记成败的命令不说成功或失败。
        assert_eq!(overview.matches("since the last edit").count(), 3, "{overview}");
        let dialogue = fs::read_to_string(dir.path().join(part_name(1))).unwrap();
        assert!(dialogue.contains("[the same command succeeded later in #5]"), "{dialogue}");
        assert!(dialogue.contains("[the same command failed before in #3]"), "{dialogue}");
        assert_eq!(dialogue.matches("the same command").count(), 2, "{dialogue}");
    }

    #[test]
    fn a_quiet_commit_is_named_by_the_log_after_it() {
        let command = "git commit -q -m 'fix(node): x' ; git log --oneline -2";
        assert_eq!(commits_in(command, "ok\n[dev 1a2b3c4] 改成2\n1a2b3c4 改成2\n"), ["1a2b3c4 改成2"]);
        assert_eq!(commits_in(command, "95c5d06d fix(node): x\n0488cdcb feat: y\n"), ["95c5d06d fix(node): x"]);
        assert!(COMMIT.is_match("cd a && git -c x=y commit -q") && !COMMIT.is_match("cat scripts/git-hooks/pre-commit"));
        // 被钩子拦下时，日志里最新的是上一个提交。
        assert!(commits_in(command, "pnpm: not found\n0488cdcb feat: y\n").is_empty());
    }

    /// 目录有上限，说明从哪接着看；写进文件的是全的。
    #[test]
    fn a_long_index_says_where_the_rest_is() {
        let turns = (0..400).map(|n| Turn { line: n + 1, ask: "长".repeat(100), ..Turn::default() }).collect();
        let opened = Opened {
            head: vec!["head".into()], turns, work: vec![], failed: vec![], repeats: vec![], delegated: vec![], started: None,
            parts: vec![Part { text: "x".repeat(INLINE_BYTES * 2), ..Part::default() }],
        };
        let (all, index) = (opened.overview(usize::MAX), opened.answer(Path::new("/d")));
        assert!(index.len() < INDEX_BYTES + 1000, "{}", index.len());
        let line: usize = index.split("overview.md from line ").nth(1).unwrap().split(']').next().unwrap().parse().unwrap();
        let rest: Vec<_> = all.lines().skip(line - 1).collect();
        assert!(rest[0].starts_with("### turn "));
        let shown = index.matches("### turn ").count();
        // 最后一轮总在目录里，所以两边都有它。
        assert!(index.contains("### turn 399\n"));
        assert_eq!(shown + rest.iter().filter(|line| line.starts_with("### turn ")).count(), 401);
    }

    /// 重开同一个会话整份换掉；旧的只留最近几个，没写完的临时目录不留。
    #[test]
    fn reopening_replaces_and_old_ones_are_pruned() {
        let root = tempfile::tempdir().unwrap();
        for n in 0..KEEP_SESSIONS + 3 {
            let work = Workdir::new(root.path()).unwrap();
            fs::write(work.0.join("overview.md"), n.to_string()).unwrap();
            let dir = root.path().join(format!("s{}", n.saturating_sub(1)));
            work.install(&dir).unwrap();
            fs::File::open(&dir).unwrap().set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(n as u64)).unwrap();
            prune(root.path(), &dir);
        }
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), KEEP_SESSIONS);
        assert!(!root.path().join("s0").exists());
        let work = Workdir::new(root.path()).unwrap();
        fs::write(work.0.join("new.md"), "").unwrap();
        let dir = root.path().join("s11");
        work.install(&dir).unwrap();
        assert!(dir.join("new.md").exists() && !dir.join("overview.md").exists());
    }
}
