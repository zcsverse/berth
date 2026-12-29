//! `berth_doctor`：检查 Berth 自己，或把问题填进 GitHub 新建页给用户提交。实现在 `crate::doctor`。

use serde_json::{json, Value};

use super::{opt_str, req_str, skills};
use crate::doctor;

pub(super) fn definition() -> Value {
    json!({
        "name": "berth_doctor",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["check", "trace", "state", "report"] },
                "device": { "type": "string" },
                "at": { "type": "string", "description": "时间，如 `14:32`" },
                "gui": { "type": "string" },
                "find": { "type": "string" },
                "min_ms": { "type": "integer", "description": "只看比这慢的" },
                "title": { "type": "string", "description": "会公开：不写项目名、文件名、密钥和正在处理的内容" },
                "problem": { "type": "string", "description": "同 title" },
                "steps": { "type": "string" },
                "expected": { "type": "string" }
            },
            "required": ["action"]
        }
    })
}

pub(super) async fn call(args: &Value) -> Result<String, String> {
    let options = doctor::Options {
        device: opt_str(args, "device"),
        at: opt_str(args, "at"),
        gui: opt_str(args, "gui").map(Into::into),
        no_ui: false,
    };
    // 结果大多一看就懂；看不懂时才需要读说明。
    let explained = |text: String| match skills::path("doctor.md") {
        Some(path) => format!("{text}\n\nHow to read this, if unclear: {}", path.display()),
        None => text,
    };
    match req_str(args, "action")?.as_str() {
        "trace" => {
            let filter = doctor::Filter { find: opt_str(args, "find"), min_ms: args["min_ms"].as_u64() };
            doctor::trace(options, filter).await.map(explained).map_err(|error| error.message)
        }
        "state" => doctor::state(options, opt_str(args, "find")).await.map(explained).map_err(|error| error.message),
        "check" => {
            let report = doctor::check(options).await.map_err(|error| error.message)?;
            Ok(explained(report.render()))
        }
        "report" => {
            let issue = doctor::report::Issue {
                title: req_str(args, "title")?,
                problem: req_str(args, "problem")?,
                steps: opt_str(args, "steps"),
                expected: opt_str(args, "expected"),
            };
            doctor::report::report(issue).await
        }
        other => Err(format!("unknown action `{other}`: use check, trace, state or report")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reports_need_a_title_and_a_problem() {
        for (args, missing) in [
            (json!({}), "action"),
            (json!({ "action": "report", "problem": "p" }), "title"),
            (json!({ "action": "report", "title": "t" }), "problem"),
            (json!({ "action": "submit" }), "check, trace, state or report"),
        ] {
            let error = call(&args).await.unwrap_err();
            assert!(error.contains(missing), "{error}");
        }
    }
}
