//! 一个会话此刻的用量：上下文占了多少、累计请求了多少、哪些工具最占地方。
//!
//! 总量只取 API 报回的用量，按请求 id 去重（Claude 一次回答写好几条记录）；各工具的份额是按字数估的。
//! 打开时现算，不建索引。用量记在哪由 `sessions.json` 顶层 `usage` 声明，这里不认 Agent。

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::session_events::{read_items, Event, Item, Test, Who};
use crate::session_files::tool_line;
use crate::sessions::{estimate_tokens, parse_usage, select_json, value_string, Selector, SessionSpec, Usage};

/// `sessions.json` 顶层 `usage` 的一条：命中 `when` 的记录里，各项在哪。
#[derive(Debug, Clone, Deserialize)]
pub struct UsageSpec {
    pub when: BTreeMap<String, Test>,
    /// 请求 id：相同的算一次，后写的为准。
    #[serde(default)]
    pub id: Option<Selector>,
    #[serde(default)]
    pub usage: Option<Selector>,
    #[serde(default)]
    pub model: Option<Selector>,
    /// 上下文上限。
    #[serde(default)]
    pub window: Option<Selector>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    pub model: Option<String>,
    /// 最近一次请求的上下文；压缩后还没有新请求时为空。
    pub context: Option<u64>,
    /// 上限；不知道就是空，不猜。
    pub window: Option<u64>,
    /// 离自动压缩多远，Agent 自己报的百分比；压缩窗口可以远小于上限。
    pub compact_percent: Option<u64>,
    pub requests: usize,
    pub total: Usage,
    pub compactions: usize,
    /// 上次压缩以来的调用，按估算大小从大到小。
    pub tools: Vec<ToolShare>,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolShare {
    pub name: String,
    pub calls: usize,
    /// 参数加返回，估算。
    pub tokens: u64,
    /// 其中最大的一次。
    pub largest: u64,
    /// 那一次对谁做。
    pub largest_call: String,
}

/// 会话文件里没有上限时，插件替 Agent 写在 `~/.cache/berth/context-window/<会话 id>` 里的。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reported {
    window: u64,
    #[serde(default)]
    used_percent: Option<f64>,
}

fn reported(id: &str) -> Option<Reported> {
    if id.is_empty() || id.starts_with('.') || id.contains(['/', '\\']) {
        return None;
    }
    let file = crate::paths::expand_tilde(&format!("~/.cache/berth/context-window/{id}"));
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

/// 没有声明 `usage` 的 Agent 为 `None`。
pub fn session_usage(spec: &SessionSpec, path: &Path, id: &str) -> Option<SessionUsage> {
    if spec.usage.is_empty() {
        return None;
    }
    let mut seen = SessionUsage::default();
    let mut requests: HashMap<String, Usage> = HashMap::new();
    let mut calls: Vec<(String, u64, String)> = Vec::new();
    let mut by_id: HashMap<String, usize> = HashMap::new();
    let mut unnamed: VecDeque<usize> = VecDeque::new();
    let mut since_compaction = false;
    read_items(spec, path, |_, _, item| match item {
        Item::Record(record) => {
            for row in spec.usage.iter().filter(|row| row.when.iter().all(|(at, test)| test.passes(record.pointer(at)))) {
                let field = |selector: &Option<Selector>| select_json(record, selector.as_ref()?);
                if let Some(window) = field(&row.window).and_then(|value| value.as_u64()).filter(|window| *window > 0) {
                    seen.window = Some(window);
                }
                let usage = field(&row.usage).as_ref().and_then(parse_usage);
                // Agent 自己补的占位回答用量全是 0，它的模型名也不算。
                if row.usage.is_some() && usage.is_none() {
                    continue;
                }
                seen.model = field(&row.model).as_ref().and_then(value_string).or(seen.model.take());
                if let Some(usage) = usage {
                    let key = field(&row.id).as_ref().and_then(value_string).unwrap_or_else(|| format!("#{}", requests.len()));
                    // 同一请求的重复记录可能写在压缩之后，不能当成新请求。
                    if requests.insert(key, usage) != Some(usage) {
                        seen.context = Some(usage.context());
                        since_compaction = true;
                    }
                }
            }
        }
        // 压缩可能记成好几条，中间没有别的内容就是同一次。
        Item::Event(Event::Said { who: Who::Summary, .. }) => {
            seen.compactions += usize::from(std::mem::take(&mut since_compaction));
            seen.context = None;
            calls.clear();
            by_id.clear();
            unnamed.clear();
        }
        Item::Event(Event::Call { id, name, arguments }) => {
            let line = tool_line(&json!({ "name": name, "arguments": arguments })).unwrap_or_default();
            match id {
                Some(id) => drop(by_id.insert(id, calls.len())),
                None => unnamed.push_back(calls.len()),
            }
            let target = line.trim_start_matches("→ ").trim_start_matches(name.as_str()).trim_start().to_owned();
            calls.push((name, estimate_tokens(&arguments), target));
        }
        Item::Event(Event::Result { id, text, .. }) => {
            let index = id.map_or_else(|| unnamed.pop_front(), |id| by_id.get(&id).copied());
            if let Some(call) = index.and_then(|index| calls.get_mut(index)) {
                call.1 += estimate_tokens(&text);
            }
        }
        Item::Event(_) => {}
    });

    seen.requests = requests.len();
    for usage in requests.values() {
        seen.total.input += usage.input;
        seen.total.output += usage.output;
        seen.total.cache_read += usage.cache_read;
        seen.total.cache_write += usage.cache_write;
    }
    let mut tools: BTreeMap<String, ToolShare> = BTreeMap::new();
    for (name, tokens, line) in calls {
        let tool = tools.entry(name.clone()).or_insert_with(|| ToolShare { name, ..ToolShare::default() });
        tool.calls += 1;
        tool.tokens += tokens;
        if tokens >= tool.largest {
            (tool.largest, tool.largest_call) = (tokens, line);
        }
    }
    seen.tools = tools.into_values().collect();
    seen.tools.sort_by_key(|tool| std::cmp::Reverse(tool.tokens));
    if let Some(reported) = reported(id) {
        seen.window = Some(reported.window);
        seen.compact_percent = seen.context.and(reported.used_percent).map(|percent| percent as u64);
    }
    Some(seen)
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    /// 同一请求写了几条只算一次、后写的为准；压缩后旧的调用与上下文不再算在内，累计仍然都算。
    #[test]
    fn requests_count_once_and_compaction_clears_the_context() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.jsonl");
        let spec: SessionSpec = serde_json::from_value(json!({
            "storage": "jsonl", "path": dir.path(), "session": {},
            "message": { "record": ["user", "assistant"], "value": "/message", "role": "/role", "content": "/content" },
            "log": { "rows": [{ "when": { "/type": "compacted" }, "as": "summary" }] },
            "usage": [
                { "when": { "/type": "assistant" }, "id": "/message/id", "usage": "/message/usage", "model": "/message/model" },
                { "when": { "/type": "limits" }, "window": "/window" }
            ]
        }))
        .unwrap();
        let answer = |id: &str, input: u64, output: u64, content: Value| {
            json!({ "type": "assistant", "message": { "role": "assistant", "id": id, "model": "m1", "content": content,
                "usage": { "input_tokens": input, "cache_read_input_tokens": 100, "output_tokens": output } } })
        };
        let call = |id: &str, name: &str| json!([{ "type": "tool_use", "id": id, "name": name, "input": { "command": "ls" } }]);
        let result = |id: &str, text: &str| {
            json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "content": text }] } })
        };
        let mut lines = vec![
            json!({ "type": "limits", "window": 1000 }),
            answer("r1", 10, 1, json!([{ "type": "text", "text": "好" }])),
            answer("r1", 10, 5, call("a", "Bash")),
            result("a", &"x".repeat(400)),
        ];
        let read = |lines: &[Value]| {
            std::fs::write(&path, lines.iter().map(|line| format!("{line}\n")).collect::<String>()).unwrap();
            session_usage(&spec, &path, "").unwrap()
        };
        let before = read(&lines);
        assert_eq!((before.requests, before.total.output, before.context, before.window), (1, 5, Some(110), Some(1000)));
        assert_eq!((before.tools[0].calls, before.tools[0].largest_call.as_str()), (1, "ls"));
        assert!((100..115).contains(&before.tools[0].tokens), "{:?}", before.tools);

        lines.extend([json!({ "type": "compacted" }), json!({ "type": "compacted" }), answer("r1", 10, 5, json!([]))]);
        let compacted = read(&lines);
        assert_eq!((compacted.compactions, compacted.context, compacted.tools.len()), (1, None, 0));

        lines.extend([
            answer("r2", 20, 7, call("b", "Read")),
            json!({ "type": "assistant", "message": { "role": "assistant", "id": "x", "model": "<synthetic>", "content": [], "usage": { "input_tokens": 0 } } }),
        ]);
        let after = read(&lines);
        assert_eq!((after.requests, after.total.output, after.total.cache_read), (2, 12, 200));
        assert_eq!((after.context, after.model.as_deref()), (Some(120), Some("m1")));
        assert_eq!(after.tools.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>(), ["Read"]);
    }
}
