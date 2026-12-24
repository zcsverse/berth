//! 终端与网页文本的共用处理：去噪、过滤、只取新增、截断。

/// 去掉只由盲文字符组成的行（加载动画、启动字符画），合并连续空行。
/// 终端内容已是渲染后的纯文本，不需要再处理转义序列。
pub(super) fn clean(text: &str) -> String {
    let mut lines: Vec<&str> = Vec::new();
    for line in text.lines().map(str::trim_end) {
        let art = !line.is_empty()
            && line
                .chars()
                .all(|c| c.is_whitespace() || ('\u{2800}'..='\u{28ff}').contains(&c));
        if art || (line.is_empty() && lines.last().is_none_or(|last| last.is_empty())) {
            continue;
        }
        lines.push(line);
    }
    lines.join("\n").trim_end().to_owned()
}

/// 只留命中的行及其上下文，返回文本与命中数；忽略大小写。
/// 模型常把 `\|` 当「或」用，照样支持；不是合法正则就按字面找。
pub(super) fn grep(text: &str, pattern: &str, context: usize) -> (String, usize) {
    let build = |pattern: &str| {
        regex::RegexBuilder::new(pattern)
            .case_insensitive(true)
            .build()
    };
    let Ok(regex) = build(&pattern.replace("\\|", "|")).or_else(|_| build(&regex::escape(pattern)))
    else {
        return (String::new(), 0);
    };
    let lines: Vec<&str> = text.lines().collect();
    let hits: Vec<usize> = (0..lines.len())
        .filter(|&index| regex.is_match(lines[index]))
        .collect();
    let mut out: Vec<&str> = Vec::new();
    let mut next = 0;
    for &hit in &hits {
        let start = hit.saturating_sub(context).max(next);
        let end = (hit + context + 1).min(lines.len());
        if start > next && !out.is_empty() {
            out.push("...");
        }
        if start < end {
            out.extend(&lines[start..end]);
            next = end;
        }
    }
    (out.join("\n"), hits.len())
}

/// 两次读到的末尾内容相比，后一次多出来的行。对不上（整屏重画、滚过太多）就返回全部。
pub(super) fn added_lines(before: &str, after: &str) -> String {
    let old: Vec<&str> = before.lines().collect();
    let new: Vec<&str> = after.lines().collect();
    let overlap = |old: &[&str]| {
        (1..=old.len().min(new.len()))
            .rev()
            .find(|&n| old[old.len() - n..] == new[..n])
            .unwrap_or(0)
    };
    // 上次的末行常是提示符，之后会被接着写，所以也试试不算它。
    let same = overlap(&old).max(overlap(&old[..old.len().saturating_sub(1)]));
    new[same..].join("\n")
}

/// 超长时留末尾（终端：最新的在最后）。
pub(super) fn keep_tail(text: String, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text;
    }
    let tail: String = text.chars().skip(total - max_chars).collect();
    format!("[... first {} of {total} chars omitted; use `grep` to filter ...]\n{tail}", total - max_chars)
}

/// 超长时留开头（网页：标题和首段在最前）。
pub(super) fn keep_head(text: String, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text;
    }
    let head: String = text.chars().take(max_chars).collect();
    format!("{head}\n[... last {} of {total} chars omitted; use `grep` or raise `maxChars` ...]", total - max_chars)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_drops_art_and_extra_blanks_but_keeps_rules() {
        assert_eq!(clean("\n⠋⠙\na  \n\n\n-----\nb\n\n"), "a\n\n-----\nb");
    }

    #[test]
    fn grep_supports_bre_or_context_and_invalid_patterns() {
        let text = "1\nERROR x\n3\n4\n5\n6\nwarn y\n8";
        assert_eq!(grep(text, r"error\|warn", 1), ("1\nERROR x\n3\n...\n6\nwarn y\n8".into(), 2));
        assert_eq!(grep("a\nfoo(\nb", "foo(", 0), ("foo(".into(), 1));
        assert_eq!(grep(text, "nope", 2), (String::new(), 0));
        // 相邻命中的上下文不重复。
        assert_eq!(grep("a\nb\nc", "a|b", 1), ("a\nb\nc".into(), 2));
    }

    #[test]
    fn added_lines_follow_scrolling_and_prompt_edits() {
        assert_eq!(added_lines("a\nb", "a\nb\nc"), "c");
        assert_eq!(added_lines("a\nb\nc", "b\nc\nd"), "d");
        assert_eq!(added_lines("a\n$", "a\n$ ls\nfile\n$"), "$ ls\nfile\n$");
        assert_eq!(added_lines("a", "a"), "");
        assert_eq!(added_lines("x\ny", "p\nq"), "p\nq");
    }

    #[test]
    fn truncation_counts_chars() {
        assert!(keep_tail("中文字".into(), 1).ends_with("\n字"));
        assert!(keep_head("中文字".into(), 1).starts_with("中\n"));
        assert_eq!(keep_tail("中文".into(), 2), "中文");
    }
}
