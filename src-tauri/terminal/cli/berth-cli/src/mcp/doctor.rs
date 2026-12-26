//! `berth_doctor`：检查 Berth 自己，或把问题填进 GitHub 新建页给用户提交。实现在 `crate::doctor`。

use serde_json::{json, Value};

use super::{opt_str, req_str, skills};
use crate::doctor;

pub(super) fn definition() -> Value {
    json!({
        "name": "berth_doctor",
        "description": "Find out why Berth itself misbehaves, is slow or looks wrong: check its state and window, trace what happened around a click, a command or a moment, or see what it is doing right now. Or prepare a bug report for its developers. Reporting only opens a prefilled page; the user submits it. Never put conversation text, file contents, secrets or project names in a report.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["check", "trace", "state", "report"], "description": "check: read-only look at install, running parts, running Agents with their session ids, config, devices, logs and a screenshot of the window; trace: slow or failed commands in time order, each with the click before it, where the time went, the steps in the host and the log lines written during it (with source file and line); state: what Berth is doing right now: commands running and the step each is in, watched directories, connected pages and devices, database connections, threads; report: open a prefilled issue page." },
                "device": { "type": "string", "description": "check, trace, state: another mesh device (its window is not included)." },
                "at": { "type": "string", "description": "check, trace: only within 5 minutes of this time, `14:32` local or RFC 3339." },
                "gui": { "type": "string", "description": "check, trace, state: control socket of another Berth on this machine, to look at that one instead." },
                "find": { "type": "string", "description": "trace: only commands, clicks or log lines containing this: a command or control name, device, log text or call id. Also lists fast ones. state: only lines containing this." },
                "min_ms": { "type": "integer", "description": "trace: only commands that took at least this long." },
                "title": { "type": "string", "description": "report: the symptom in one line." },
                "problem": { "type": "string", "description": "report: what happened." },
                "steps": { "type": "string", "description": "report: how to reproduce it." },
                "expected": { "type": "string", "description": "report: what should have happened." }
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
