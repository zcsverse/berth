//! 一步调用在对话里留多少：只按 `sessions.json` 声明的种类取舍，不认工具名与 Agent 名。
//! 省掉的都写明省了几行、多大、全文在哪；全文总在 `steps/NNNN.md`。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;

use berth_tool_core::tool_parts::{EditDetail, ToolDetail};
use regex::Regex;

/// 一行最多留这么多字；压缩过的脚本、数据常常一行几十万字。
const LINE_CHARS: usize = 300;
/// 一处报错最多往下带这么多行：够放断言差异与一个编译错误。
const BLOCK_LINES: usize = 14;
/// 调用栈每处最多留这么多行：先出现的无关警告带着一长串栈时，会把后面真正的报错挤掉。
const STACK_LINES: usize = 2;
/// 样子相同（只差数字）的报错行最多留几处。
const SAME_SHAPE: usize = 2;

macro_rules! pattern {
    ($name:ident, $text:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($text).expect("valid pattern"));
    };
}

pattern!(ANSI, r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)");
// 说出错在哪的行：编译器、断言、异常、系统报错各自的固定写法。
pattern!(
    CAUSE,
    r"(?x)
    (?i:^\W*(?:fatal|error|uncaught|panic)\b(?:\s\w+)?\s*(?:\[|:(?:[^:]|$)))
    | ^\s*Traceback\ \(
    | (?i:\bunhandled\s(?:errors?|rejections?|exceptions?)\b)
    | \b[A-Z]\w*(?:Error|Exception)\b\s*:(?:[^:]|$)
    | \bpanicked\ at\b | ^\s*assertion\b | \(core\ dumped\) | \b[Ss]egmentation\ fault\b
    | :\ command\ not\ found | \bNo\ such\ file\ or\ directory\b | \bPermission\ denied\b
    | \bnpm\ ERR! | \bERR_[A-Z]
    | \d+:\d+:?\s+(?:-\s+)?error\b | \berror\ TS\d+ | :\d+:\ (?:fatal\ )?error:
    | ^E\s{2,}\S
    "
);
// 只说哪一项没过。
pattern!(FAILED_ITEM, r"\bFAILED\b|^\s*FAIL\b|^\s*[✗✖✕×❌]|^\s*--- FAIL|^not ok \d");
// 提到出错；进度行、汇总行里也常有这些词。
pattern!(MENTION, r"(?i)\b(?:errors?|fail(?:ed|ures?)?|exceptions?|denied|timed out|refused|cannot|unable to)\b|失败|错误|报错");
pattern!(NONE_FAILED, r"(?i)\b(?:0|no)\s+(?:errors?|fail(?:ed|ures?)?|problems?)\b|\b(?:errors?|fail(?:ed|ures?)?)\s*[:=]\s*0\b");
pattern!(
    PROGRESS,
    r"^\s*(?:[✓✔√]|PASS\b|ok\b|\[?\d+/\d+\]?\s|(?:Compiling|Checking|Fresh|Building|Linking|Running|Download(?:ing|ed)|Install(?:ing|ed)|Unpacking|Fetching)\b)|\.\.\. ok$"
);
// 报错后面仍属于它的行。
pattern!(DETAIL, r"^(?:\s+\S|[+\-|>=^~]|E\s|at\s|(?:left|right|expected|received|actual|note|help|caused by)\b)");
pattern!(STACK, r#"^\s+(?:at\s\S|\d+:\s|File\s")"#);
pattern!(RULER, r"⎯{8,}|─{8,}|━{8,}|═{8,}|={8,}|-{8,}|\*{8,}");
pattern!(DIGITS, r"[0-9a-f]{7,40}|\d+");

// 测试命令：命令位置上写着测试程序本身；引号里、参数里提到的不算。`cmd:` 是把命令写进脚本参数的写法。
pattern!(
    TEST,
    r#"(?mx)
    (?:^|&&|\|\||[;|(]|\bdo\b|\bthen\b|\b(?:cmd|command)["']?\s*:\s*["'`])\s*
    (?:(?:[A-Za-z_]\w*=\S*|sudo|time|command|exec|env|nice|npx|bunx|uvx|uv\ run|poetry\ run|timeout\s+(?:-\S+\s+)*\d\S*)\s+)*
    (?:cargo\s+(?:\+\S+\s+)?(?:test|nextest)
      |(?:pnpm|npm|yarn|bun)\s+(?:(?:run|exec|-\S+)\s+)*(?:test|vitest|jest|playwright)
      |(?:\S*/)?(?:vitest|jest|pytest|py\.test|phpunit|rspec|ctest)
      |(?:\S*/)?python3?\s+(?:-\S+\s+)*?-m\s+(?:pytest|unittest)
      |(?:go|playwright|deno|dotnet|swift|mix|flutter)\s+test
      |node\s+(?:\S+\s+)*?--test
      |(?:\S*/)?(?:gradlew?|mvnw?)\s+(?:\S+\s+)*?test
      |make\s+(?:\S+\s+)*?(?:test|check)
    )(?:\s|[;&|)"'`:]|$)
    "#
);

/// 这条命令跑了测试。只认写在明处的测试程序，认不出就是认不出。
pub(super) fn runs_tests(command: &str) -> bool {
    // 写进文件的内容（heredoc）不是在执行。
    let mut until: Option<String> = None;
    let run: Vec<&str> = command
        .lines()
        .filter(|line| {
            if let Some(end) = &until {
                if line.trim() == end {
                    until = None;
                }
                return false;
            }
            until = line.split_once("<<").and_then(|(_, rest)| {
                let word = rest.trim_start_matches('-').trim_start().trim_start_matches(['\'', '"', '\\']);
                let word: String = word.chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                (!word.is_empty()).then_some(word)
            });
            true
        })
        .collect();
    TEST.is_match(&run.join("\n"))
}

/// 摘录用多少字节：开头、结尾、报错。
#[derive(Clone, Copy)]
struct Room {
    head: usize,
    tail: usize,
    errors: usize,
}

const fn room(head: usize, tail: usize, errors: usize) -> Room {
    Room { head, tail, errors }
}

/// 调用那一半：要做什么。`line` 是已经写在步骤行里的，不重复。
pub(super) fn call(detail: Option<&ToolDetail>, arguments: &str, line: &str, file: &str) -> String {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let kind = detail.map_or("", |detail| detail.kind.as_str());
    let edited = detail.is_some_and(|detail| !detail.patches.is_empty() || !detail.edits.is_empty());
    let (text, room) = match detail {
        Some(detail) if !detail.patches.is_empty() => {
            // 补丁夹在命令里时，命令本身就带着它。
            let text = if detail.commands.is_empty() { &detail.patches } else { &detail.commands };
            (text.join("\n"), room(1600, 500, 0))
        }
        Some(detail) if !detail.edits.is_empty() => {
            let many = detail.paths.len() > 1;
            let edits: Vec<_> = detail.edits.iter().map(|edit| change(edit, many)).collect();
            // 整份新写的文件只看开头。
            let room = if detail.edits.iter().all(|edit| edit.old.is_empty()) { room(800, 200, 0) } else { room(1600, 500, 0) };
            (edits.join("\n"), room)
        }
        Some(detail) if !detail.commands.is_empty() => (detail.commands.join("\n"), room(700, 300, 0)),
        _ => match kind {
            "read" | "search" => (flat(arguments), room(400, 0, 0)),
            "delegate" | "question" => (arguments.to_owned(), room(1800, 400, 0)),
            _ => (arguments.to_owned(), room(800, 400, 0)),
        },
    };
    if !edited && line.contains(&flat(&text)) {
        return String::new();
    }
    excerpt(&text, room, file)
}

/// 返回那一半，以及里面有没有写着出错原因的行。
pub(super) fn result(kind: &str, failed: Option<bool>, text: &str, file: &str) -> (String, bool) {
    if kind == "command" || failed == Some(true) {
        let shown = excerpt(text, room(200, 400, 900), file);
        return (shown, lines(text).iter().any(|line| rank(line) == Some(0)));
    }
    let room = match kind {
        // 内容就是文件本身，要看去开那个文件或这一步的全文。
        "read" | "edit" if text.len() > 200 => {
            return (gap(text.lines().count(), text.len(), file), false);
        }
        "search" => room(800, 0, 0),
        "delegate" | "question" => room(1800, 800, 0),
        _ => room(800, 500, 0),
    };
    (excerpt(text, room, file), false)
}

/// 一处改动：两头相同的行只留一行作参照。
fn change(edit: &EditDetail, name: bool) -> String {
    let (old, new): (Vec<_>, Vec<_>) = (edit.old.lines().collect(), edit.new.lines().collect());
    let same = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let after = old[same..].iter().rev().zip(new[same..].iter().rev()).take_while(|(a, b)| a == b).count();
    let mut out = Vec::new();
    if let Some(path) = edit.path.as_ref().filter(|_| name) {
        out.push(format!("@@ {path}"));
    }
    out.extend(same.checked_sub(1).map(|index| format!("  {}", old[index])));
    out.extend(old[same..old.len() - after].iter().map(|line| format!("- {line}")));
    out.extend(new[same..new.len() - after].iter().map(|line| format!("+ {line}")));
    out.extend((after > 0).then(|| format!("  {}", old[old.len() - after])));
    out.join("\n")
}

fn gap(lines: usize, bytes: usize, file: &str) -> String {
    let size = if bytes >= 1024 { format!("{:.1} KB", bytes as f64 / 1024.0) } else { format!("{bytes} B") };
    format!("[… {lines} lines, {size} left out: {file}]")
}

/// 去掉颜色码、被 `\r` 盖掉的进度与过长的分隔线；返回套在 JSON 里、整段只有一两行时，把写成 `\n` 的换行还原。
fn lines(text: &str) -> Vec<String> {
    let text = ANSI.replace_all(text, "");
    let text = RULER.replace_all(&text, |found: &regex::Captures| found[0].chars().take(4).collect::<String>());
    let nested = text.matches("\\n").count() >= 3 && text.lines().take(4).count() < 4;
    let text = if nested { text.replace("\\n", "\n").replace("\\\"", "\"").replace("\\t", "\t") } else { text.into_owned() };
    text.lines().map(|line| line.trim_end().rsplit('\r').next().unwrap_or_default().to_owned()).collect()
}

/// 0：写着出错原因；1：哪一项没过；2：提到了出错。进度、通过的与“0 failed”都不算。
fn rank(line: &str) -> Option<u8> {
    if PROGRESS.is_match(line) {
        return None;
    }
    if CAUSE.is_match(line) {
        return Some(0);
    }
    if FAILED_ITEM.is_match(line) {
        return Some(1);
    }
    MENTION.is_match(&NONE_FAILED.replace_all(line, "")).then_some(2)
}

/// 开头、结尾，加上中间的报错；放得下就给全文。
fn excerpt(text: &str, room: Room, file: &str) -> String {
    let mut all = lines(text);
    all.dedup_by(|line, before| line.is_empty() && before.is_empty());
    if all.iter().map(|line| line.len() + 1).sum::<usize>() <= room.head + room.tail {
        return all.join("\n").trim_matches('\n').to_owned();
    }
    let all: Vec<String> = all.iter().map(|line| short(line)).collect();
    let mut keep = BTreeSet::new();
    // 至少留一行，免得一行就超了的什么都不剩。
    let mut fill = |lines: &mut dyn Iterator<Item = usize>, room: usize| {
        let mut used = 0;
        for index in lines {
            used += all[index].len() + 1;
            if used > room && used != all[index].len() + 1 {
                break;
            }
            keep.insert(index);
        }
    };
    fill(&mut (0..all.len()), room.head);
    if room.tail > 0 {
        fill(&mut (0..all.len()).rev(), room.tail);
    }
    let more = if room.errors > 0 { errors(&all, room.errors, &mut keep) } else { 0 };

    let mut out = Vec::new();
    let mut next = 0;
    let skipped = |from: usize, to: usize, out: &mut Vec<String>| {
        if from < to {
            out.push(gap(to - from, all[from..to].iter().map(|line| line.len() + 1).sum(), file));
        }
    };
    for &index in &keep {
        skipped(next, index, &mut out);
        out.push(all[index].clone());
        next = index + 1;
    }
    skipped(next, all.len(), &mut out);
    if more > 0 {
        out.push(format!("[{more} more lines about errors in the parts left out]"));
    }
    out.join("\n")
}

/// 挑出报错留下，先原因、再没过的项、最后才是提到出错的行；返回没能留下的报错行数。
fn errors(all: &[String], room: usize, keep: &mut BTreeSet<usize>) -> usize {
    let ranks: Vec<_> = all.iter().map(|line| rank(line)).collect();
    let mut shapes: HashMap<String, usize> = HashMap::new();
    let mut seen_lines: HashSet<&str> = HashSet::new();
    let mut used = 0;
    for (level, most) in [(0, usize::MAX), (1, 6), (2, 3)] {
        let mut taken = 0;
        for index in (0..all.len()).filter(|index| ranks[*index] == Some(level)) {
            if keep.contains(&index) || taken >= most {
                continue;
            }
            if !seen_lines.insert(all[index].trim()) {
                continue;
            }
            let seen = shapes.entry(DIGITS.replace_all(&all[index], "#").into_owned()).or_default();
            *seen += 1;
            if *seen > SAME_SHAPE {
                continue;
            }
            let end = if level == 0 { block_end(all, index) } else { index + 1 };
            let from = if level == 0 { index.saturating_sub(1) } else { index };
            let mut stack = 0;
            for (line, text) in all.iter().enumerate().take(end).skip(from) {
                stack += usize::from(STACK.is_match(text));
                if keep.contains(&line) || (stack > STACK_LINES && STACK.is_match(text)) {
                    continue;
                }
                if used + text.len() + 1 > room {
                    break;
                }
                used += text.len() + 1;
                keep.insert(line);
            }
            taken += 1;
        }
    }
    (0..all.len()).filter(|index| ranks[*index].is_some_and(|rank| rank < 2) && !keep.contains(index)).count()
}

/// 报错从 `start` 起到哪一行为止：连着的，以及空一行后缩进或带差异记号的；又开始报进度就停。
fn block_end(all: &[String], start: usize) -> usize {
    let last = all.len().min(start + BLOCK_LINES);
    let mut end = start + 1;
    while end < last {
        let apart = all[end].is_empty() && !all.get(end + 1).is_some_and(|next| DETAIL.is_match(next) && !PROGRESS.is_match(next));
        if apart || PROGRESS.is_match(&all[end]) {
            break;
        }
        end += 1;
    }
    end
}

fn short(line: &str) -> String {
    match line.char_indices().nth(LINE_CHARS) {
        Some((end, _)) => format!("{}…[+{} chars]", &line[..end], line[end..].chars().count()),
        None => line.to_owned(),
    }
}

/// 同一条命令：只有空白不同也算同一条。
pub(super) fn same_command(commands: &[String]) -> Option<String> {
    let text = commands.iter().flat_map(|command| command.split_whitespace()).collect::<Vec<_>>().join(" ");
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detail(kind: &str) -> ToolDetail {
        ToolDetail { kind: kind.into(), ..ToolDetail::default() }
    }

    fn noise(n: usize) -> String {
        (0..n).map(|n| format!("   Compiling error-tools v{n}.0 (failed: 0)\nretry {n}: 0 errors so far\n")).collect()
    }

    /// 埋在长输出中间的断言差异与编译错误要留全，进度行里的 error / failed 不占地方。
    #[test]
    fn errors_in_the_middle_survive_and_noise_does_not() {
        let assertion = "thread 'a::b' panicked at src/a.rs:3:9:\nassertion `left == right` failed: totals differ\n  left: 6210\n right: 13798";
        let compile = "error[E0308]: mismatched types\n  --> src/b.rs:7:5\n   |\n 7 |     \"x\"\n   |     ^^^ expected `u32`, found `&str`";
        let vitest = "AssertionError: expected 1 to be 2\n\n- Expected\n+ Received\n\n- 2\n+ 1";
        let text = format!("start\n{}{assertion}\n\n{}{compile}\n\n{}{vitest}\n\n{}end of run", noise(300), noise(300), noise(300), noise(300));
        let (shown, errors) = result("command", None, &text, "steps/0007.md");
        assert!(errors);
        for part in [assertion, compile, vitest, "start", "end of run"] {
            assert!(shown.contains(part), "missing:\n{part}\n---\n{shown}");
        }
        assert!(shown.contains("lines, ") && shown.contains("left out: steps/0007.md]"), "{shown}");
        assert!(shown.len() < 2600, "{} \n{shown}", shown.len());
        // 前面无关警告带的长调用栈不能把后面的报错挤掉。
        let warning = format!("Error: Not implemented: getContext\n{}", "    at Object.call (/node_modules/jsdom/lib/x.js:12:1)\n".repeat(60));
        let text = format!("{}{}\n{}TypeError: list.item is not a function\n{}", noise(50), warning.repeat(3), noise(50), noise(50));
        assert!(result("command", None, &text, "f").0.contains("TypeError: list.item"), "{}", result("command", None, &text, "f").0);
        // 打印出来的代码不是报错。
        for code in ["    Error::new(kind)", "|error| {", "error!(\"x\")", "io::Error::from(e)"] {
            assert!(!result("command", None, code, "f").1, "{code}");
        }
        assert!(result("command", None, "Traceback (most recent call last):", "f").1);
        // 只有进度噪音时：只剩开头结尾。
        let (shown, errors) = result("command", None, &noise(2000), "f");
        assert!(!errors && shown.len() < 1100 && shown.matches("left out").count() == 1, "{shown}");
    }

    /// 上百条同类报错也有上限，并说明还有多少没列。
    #[test]
    fn a_flood_of_errors_is_bounded_and_counted() {
        let flood: String = (0..500).map(|n| format!("test case_{n} ... FAILED\nerror: cannot open file {n}\n\n")).collect();
        let (shown, _) = result("command", Some(true), &flood, "f");
        assert!(shown.len() < 2600, "{}", shown.len());
        assert!(shown.contains("more lines about errors in the parts left out"), "{shown}");
        // 压成一行的长输出、颜色码、`\r` 进度。
        let (shown, _) = result("command", None, &format!("\u{1b}[31mred\u{1b}[0m\n10%\r100%\n{}", "x".repeat(50_000)), "f");
        assert!(shown.starts_with("red\n100%\n") && shown.contains("…[+49700 chars]"), "{shown}");
        // 套在 JSON 里的返回，换行写成了 `\n`。
        let nested = format!("{{\"output\":\"{}error: disk full\\n  while writing a\\n{}\"}}", "line\\n".repeat(900), "line\\n".repeat(900));
        assert!(result("command", None, &nested, "f").0.contains("error: disk full\n  while writing a"));
    }

    #[test]
    fn each_kind_keeps_what_matters() {
        let long = (0..400).map(|n| format!("line {n}\n")).collect::<String>();
        // 读文件只记读了哪几行；搜索留前几条；认不出的留两头。
        let read = call(Some(&detail("read")), "file_path: /a.rs\noffset: 10\nlimit: 5", "Read /a.rs", "f");
        assert_eq!(read, "file_path: /a.rs offset: 10 limit: 5");
        assert_eq!(result("read", None, &long, "f").0, "[… 400 lines, 3.4 KB left out: f]");
        let search = result("search", None, &long, "f").0;
        assert!(search.starts_with("line 0\n") && search.ends_with("left out: f]"), "{search}");
        let unknown = result("", None, &long, "f").0;
        assert!(unknown.starts_with("line 0\n") && unknown.ends_with("line 399"), "{unknown}");
        // 改动留差异，两头相同的行不重复。
        let mut edit = detail("edit");
        edit.edits = vec![EditDetail { path: Some("/a.rs".into()), old: "a\nb\nold\nc\nd".into(), new: "a\nb\nnew\nc\nd".into() }];
        assert_eq!(call(Some(&edit), "", "Edit /a.rs", "f"), "  b\n- old\n+ new\n  c");
        // 步骤行里已经写全的命令不重复。
        let mut run = detail("command");
        run.commands = vec!["cargo test".into()];
        assert_eq!(call(Some(&run), "command: cargo test", "Bash cargo test", "f"), "");
    }

    #[test]
    fn only_commands_that_run_a_test_program_count_as_tests() {
        for command in [
            "cargo test -p a", "cd src-tauri && CARGO_BUILD_JOBS=4 timeout 170 cargo test --lib 2>&1 | tail", "pnpm vitest run a.test.ts",
            "pnpm exec vitest run", "npm test", "npx jest a", "python3 -I -m pytest -q", "node --test electron/*.test.cjs", "./node_modules/.bin/vitest run",
            "tools.exec_command({\"cmd\":\"cargo test -p a\"})", "cat > a <<'EOF'\nx\nEOF\ngo test ./...",
        ] {
            assert!(runs_tests(command), "{command}");
        }
        for command in [
            "rg 'cargo test' docs", "git commit -m \"cargo test passes\"", "cargo check --tests", "cat a.test.ts", "echo npm test",
            "cat > run.sh <<'EOF'\ncargo test\nEOF", "ls tests", "pnpm exec eslint a.test.ts",
        ] {
            assert!(!runs_tests(command), "{command}");
        }
    }
}
