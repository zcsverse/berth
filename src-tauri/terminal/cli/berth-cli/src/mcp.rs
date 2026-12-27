//! 标准 MCP Server（JSON-RPC 2.0 over stdio）：`berth mcp serve`。
//!
//! 只做 Agent 自己够不着的：用户在看什么、终端、浏览器、Office 文件、检查与上报、各 Agent 的会话。其余能力走 `berth` 命令，
//! 做法写在 skill 里；复用 `berth-core` / `berth-cli` 既有实现。
//! 协议由 rmcp 处理；stdout 只走 JSON-RPC，诊断日志全部走 stderr。

use rmcp::model::{
    CacheScope, CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock,
    GetSkillRequestParams, GetSkillResult, Implementation, ListResourcesResult, ListSkillsResult,
    ListToolsResult, PaginatedRequestParams, ReadResourceRequestParams, ReadResourceResponse,
    ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData as McpError, RoleServer, ServerHandler, ServiceExt};
use serde_json::{json, Value};

use crate::CliError;

mod browser;
mod doctor;
mod list;
mod office;
mod sessions;
pub(crate) mod skills;
mod terminal;
mod text;

#[derive(Debug, clap::Subcommand)]
pub(crate) enum McpCommand {
    /// 启动 stdio MCP Server，供外部 Agent（Claude / Codex / Cursor 等）调用 Berth 能力。
    Serve,
}

pub(crate) fn run(command: McpCommand) -> Result<(), CliError> {
    match command {
        McpCommand::Serve => serve_stdio(),
    }
}

fn serve_stdio() -> Result<(), CliError> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| CliError::user(format!("mcp runtime: {error}")))?;
    let served = runtime.block_on(async {
        let running = BerthMcp
            .serve(rmcp::transport::stdio())
            .await
            .map_err(|error| error.to_string())?;
        running.waiting().await.map_err(|error| error.to_string())
    });
    // tokio 的 stdin 读线程可能还挂在 read 上，不等它。
    runtime.shutdown_background();
    // 客户端没发请求就断开也走到这里，只记日志。
    if let Err(error) = served {
        eprintln!("[berth-mcp] {error}");
    }
    Ok(())
}

// 每个会话都带着这一句、工具说明与参数，所以只写到能选对工具、填对常用参数为止。其余分层给：
// 调用结果里带下一步，参数不对时报错里给正确写法，多步的做法在 skill 里（[`skills`]），用户的要求在
// `$BERTH_HOME/guides`。总长由 `the_always_loaded_part_stays_small` 把关。
use berth_tool_core::guides::INSTRUCTIONS;

/// 工具清单在进程存活期间不变，客户端可以一直缓存。
const TOOLS_TTL_MS: u64 = 60 * 60 * 1000;

/// 协议层交给 rmcp：`server/discover`（2026-07-28）与旧的 `initialize` 握手都由它应答，
/// 版本协商、`resultType` 与错误码也在那边。这里只提供身份、工具清单和工具本身。
struct BerthMcp;

impl ServerHandler for BerthMcp {
    fn get_info(&self) -> ServerConfig {
        let capabilities = ServerCapabilities::builder()
            .enable_tools()
            .enable_resources()
            .enable_skills()
            .build();
        ServerConfig::new(capabilities)
            .with_server_info(Implementation::new("berth", env!("CARGO_PKG_VERSION")))
            .with_instructions(format!("{INSTRUCTIONS}{}{}", skills::pointer(), skills::user_rules()))
    }

    async fn list_skills(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListSkillsResult, McpError> {
        Ok(skills::list())
    }

    async fn get_skill(
        &self,
        request: GetSkillRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<GetSkillResult, McpError> {
        skills::get(&request.uri)
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, McpError> {
        Ok(skills::resources())
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, McpError> {
        skills::read(&request.uri)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let tools = tool_definitions()
            .into_iter()
            .map(|mut tool| {
                tool["annotations"] = annotations(tool["name"].as_str().unwrap_or_default());
                serde_json::from_value(tool)
            })
            .collect::<Result<Vec<Tool>, _>>()
            .map_err(|error| McpError::internal_error(error.to_string(), None))?;
        let mut result = ListToolsResult::with_all_items(tools);
        result.ttl_ms = Some(TOOLS_TTL_MS);
        result.cache_scope = Some(CacheScope::Public);
        Ok(result)
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args = Value::Object(request.arguments.unwrap_or_default());
        let Some(result) = call_tool(&request.name, args).await else {
            return Err(McpError::invalid_params(
                format!("Unknown tool: {}", request.name),
                None,
            ));
        };
        // 参数不对也算工具执行出错：模型看得到原因，能自己改正重试。
        Ok(match result {
            Ok(text) => CallToolResult::success(vec![ContentBlock::text(text)]),
            Err(message) => CallToolResult::error(vec![ContentBlock::text(message)]),
        }
        .into())
    }
}

/// 工具性质：客户端据此决定要不要先问用户。会覆盖、删除或让别的程序动起来的都算 destructive。
fn annotations(name: &str) -> Value {
    let read_only = matches!(name, "berth_list" | "berth_terminal_capture" | "berth_sessions");
    let open_world = matches!(name, "berth_browser" | "berth_terminal_send" | "berth_doctor");
    if read_only {
        return json!({ "readOnlyHint": true, "openWorldHint": open_world });
    }
    json!({ "readOnlyHint": false, "destructiveHint": name != "berth_doctor", "openWorldHint": open_world })
}

/// 没有这个工具时返回 `None`。
async fn call_tool(name: &str, args: Value) -> Option<Result<String, String>> {
    Some(match name {
        "berth_list" => list::call(&args).await,
        "berth_terminal_capture" => terminal::capture(&args).await,
        "berth_terminal_send" => terminal::send(&args).await,
        "berth_browser" => browser::call(&args).await,
        "berth_office" => office::call(&args).await,
        "berth_doctor" => doctor::call(&args).await,
        "berth_sessions" => sessions::call(&args).await,
        _ => return None,
    })
}

fn req_str(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| format!("missing required string argument `{key}`"))
}

fn opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn current_dir() -> Result<String, String> {
    std::env::current_dir()
        .map(|dir| dir.to_string_lossy().into_owned())
        .map_err(|error| format!("cannot determine the current directory: {error}"))
}

fn opt_u64(args: &Value, key: &str) -> Option<u64> {
    args.get(key).and_then(Value::as_u64)
}

fn opt_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

/// 阻塞的内部调用（自建运行时、同步 IO）放到阻塞线程上跑。
async fn blocking<T: Send + 'static>(
    run: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(run)
        .await
        .map_err(|error| format!("task join error: {error}"))?
}

/// 命令以 `--json` 运行时给出的错误：有机器信封时用它，里面带「结果未知」等标记。
fn machine_error(error: CliError) -> String {
    error.json_message.unwrap_or(error.message)
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
}

pub(crate) fn tool_definitions() -> Vec<Value> {
    let mut tools = vec![list::definition(), browser::definition(), office::definition(), doctor::definition(), sessions::definition()];
    tools.extend(terminal::definitions());
    for tool in &mut tools {
        tool["description"] = skills::description(tool["name"].as_str().unwrap_or_default()).into();
    }
    tools
}

#[cfg(test)]
mod tests {
    use super::*;

    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    /// Pi 只直接露出 `launch.js` 里点名的工具，漏一个它就看不到。
    #[test]
    fn pi_lists_every_tool() {
        let launch = include_str!("../../../../../plugins/pi/launch.js");
        let listed = launch.split("directTools: [").nth(1).unwrap().split(']').next().unwrap();
        let mut listed: Vec<_> = listed.split('"').skip(1).step_by(2).collect();
        let tools = tool_definitions();
        let mut names: Vec<_> = tools.iter().map(|tool| tool["name"].as_str().unwrap()).collect();
        listed.sort_unstable();
        names.sort_unstable();
        assert_eq!(listed, names);
    }

    /// 在内存管道上起一个真的服务端，逐行发消息，收回每个带 id 的请求的应答。
    async fn exchange(messages: &[Value]) -> Vec<Value> {
        let (client, server) = tokio::io::duplex(1 << 20);
        let (input, output) = tokio::io::split(server);
        let served = tokio::spawn(async move { BerthMcp.serve((input, output)).await?.waiting().await.map_err(std::io::Error::other)?; Ok::<_, Box<dyn std::error::Error + Send + Sync>>(()) });
        let (read, mut write) = tokio::io::split(client);
        let mut lines = BufReader::new(read).lines();
        let mut replies = Vec::new();
        for message in messages {
            write.write_all(format!("{message}\n").as_bytes()).await.unwrap();
            if message.get("id").is_some() {
                let line = tokio::time::timeout(std::time::Duration::from_secs(30), lines.next_line())
                    .await
                    .expect("server must answer")
                    .unwrap()
                    .expect("connection closed without an answer");
                replies.push(serde_json::from_str(&line).unwrap());
            }
        }
        served.abort();
        replies
    }

    fn legacy_initialize() -> Value {
        json!({ "jsonrpc": "2.0", "id": "init", "method": "initialize", "params": {
            "protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": { "name": "test", "version": "1.0" }
        }})
    }

    /// 2026-07-28 的请求：没有握手，版本写在每个请求里。
    fn modern(method: &str, version: &str, mut params: Value) -> Value {
        params["_meta"] = json!({
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { "name": "test", "version": "1.0" },
        });
        json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params })
    }

    /// 旧握手之后发一条请求。
    async fn handle_message(raw: &str) -> Option<String> {
        let initialized = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        let request = serde_json::from_str(raw).unwrap();
        exchange(&[legacy_initialize(), initialized, request]).await.pop().map(|reply| reply.to_string())
    }

    #[tokio::test]
    async fn legacy_handshake_still_works() {
        let reply = exchange(&[legacy_initialize()]).await.remove(0);
        assert_eq!(reply["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(reply["result"]["serverInfo"]["name"], "berth");
        assert!(reply["result"]["instructions"].as_str().unwrap().contains("berth_list"));
        assert!(reply["result"]["capabilities"]["tools"].is_object());
        let ping: Value =
            serde_json::from_str(&handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#).await.unwrap()).unwrap();
        assert_eq!(ping["result"], json!({}));
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn modern_clients_discover_list_and_call_without_a_handshake() {
        // 工具说明里带 skill 文件的路径，比对期间不能有别的测试改 BERTH_HOME。
        let _lock = berth_tool_core::paths::TEST_ENV_LOCK
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let version = "2026-07-28";
        let replies = exchange(&[
            modern("server/discover", version, json!({})),
            modern("tools/list", version, json!({})),
            modern("tools/list", version, json!({})),
            modern("tools/call", version, json!({ "name": "berth_office", "arguments": { "action": "read" } })),
        ])
        .await;
        let discovered = &replies[0]["result"];
        assert_eq!(discovered["resultType"], "complete", "{discovered}");
        assert!(discovered["supportedVersions"].as_array().unwrap().contains(&version.into()));
        assert!(discovered["capabilities"]["tools"].is_object());
        assert!(discovered["instructions"].as_str().unwrap().contains("berth_list"));
        let listed = &replies[1]["result"];
        assert_eq!(listed["resultType"], "complete");
        assert_eq!(listed["ttlMs"], TOOLS_TTL_MS);
        assert_eq!(listed["cacheScope"], "public");
        assert_eq!(listed, &replies[2]["result"], "tool order must not change");
        assert_eq!(replies[3]["result"]["resultType"], "complete");
        assert!(replies[3]["result"]["content"][0]["text"].as_str().unwrap().contains("path"));
    }

    #[tokio::test]
    async fn unsupported_versions_are_told_what_is_supported() {
        for method in ["server/discover", "tools/list"] {
            let reply = exchange(&[modern(method, "1900-01-01", json!({}))]).await.remove(0);
            assert_eq!(reply["error"]["code"], -32022, "{method}: {reply}");
            assert_eq!(reply["error"]["data"]["requested"], "1900-01-01");
            assert!(reply["error"]["data"]["supported"].as_array().unwrap().contains(&"2026-07-28".into()));
        }
    }

    #[test]
    fn every_tool_says_whether_it_changes_things() {
        for (name, read_only, destructive) in [
            ("berth_list", true, None),
            ("berth_terminal_capture", true, None),
            ("berth_sessions", true, None),
            ("berth_terminal_send", false, Some(true)),
            ("berth_office", false, Some(true)),
            // 只出草稿、打开页面，不改也不删东西。
            ("berth_doctor", false, Some(false)),
        ] {
            let hints = annotations(name);
            assert_eq!(hints["readOnlyHint"], read_only, "{name}");
            assert_eq!(hints["destructiveHint"].as_bool(), destructive, "{name}");
        }
    }

    /// 指令只指向一个入口，工具说明指向自己那份；文件不在就不提。标准 skills / resources 列出并读到同一批文件。
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn builtin_skill_is_pointed_at_and_served() {
        let _lock = berth_tool_core::paths::TEST_ENV_LOCK
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let home = tempfile::tempdir().unwrap();
        let previous = std::env::var_os("BERTH_HOME");
        std::env::set_var("BERTH_HOME", home.path());
        let ask = |method: &'static str, params: Value| async move {
            exchange(&[modern(method, "2026-07-28", params)]).await.remove(0)
        };
        let without = (ask("server/discover", json!({})).await, tool_definitions());
        let dir = home.path().join("skills/berth");
        std::fs::create_dir_all(&dir).unwrap();
        for (name, text) in berth_tool_core::builtin::skill_files() {
            std::fs::write(dir.join(name), text).unwrap();
        }
        // 用户自己的 skill 与内置目录里多出来的文件都不对外。
        std::fs::create_dir_all(home.path().join("skills/mine")).unwrap();
        std::fs::write(home.path().join("skills/mine/SKILL.md"), "---\nname: mine\ndescription: x\n---\n").unwrap();
        std::fs::write(dir.join("private.md"), "secret").unwrap();
        let with = (ask("server/discover", json!({})).await, tool_definitions());
        let listed = ask("skills/list", json!({})).await;
        let resources = ask("resources/list", json!({})).await;
        let mut contents = Vec::new();
        for resource in resources["result"]["resources"].as_array().unwrap() {
            contents.push(ask("resources/read", json!({ "uri": resource["uri"] })).await);
        }
        // 说明里已有要点，不要求先读文件；写错 `ops` 时才指过去。
        let demo = home.path().join("demo.docx");
        let office_call = |mut args: Value| {
            args["path"] = json!(demo);
            async move { call_tool("berth_office", args).await.unwrap() }
        };
        let spec = json!({ "format": "docx", "blocks": [{ "type": "paragraph", "text": "Hello" }] });
        office_call(json!({ "action": "create", "spec": spec })).await.unwrap();
        let rejected = office_call(json!({ "action": "edit", "ops": [{ "op": "nope" }] })).await;
        let mut refused = Vec::new();
        for uri in [
            "skill://mine/SKILL.md",
            "skill://berth/private.md",
            "skill://berth/../mine/SKILL.md",
            "skill://berth/%2e%2e/mine/SKILL.md",
            "skill://berth//etc/passwd",
        ] {
            refused.push(ask("resources/read", json!({ "uri": uri })).await);
        }
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }

        let instructions = |reply: &Value| reply["result"]["instructions"].as_str().unwrap().to_owned();
        assert!(!instructions(&without.0).contains(".md"));
        assert!(instructions(&with.0).contains(&*dir.join("SKILL.md").to_string_lossy()));
        assert_eq!(instructions(&with.0).matches(".md").count(), 1, "只有一个入口");
        let office = |tools: &[Value]| {
            let tool = tools.iter().find(|tool| tool["name"] == "berth_office").unwrap();
            tool["description"].as_str().unwrap().to_owned()
        };
        // `instructions` 不一定到得了模型，工具说明里也要有入口。
        let list = with.1.iter().find(|tool| tool["name"] == "berth_list").unwrap();
        assert!(list["description"].as_str().unwrap().contains(&*dir.join("SKILL.md").to_string_lossy()));
        assert!(!office(&with.1).contains(".md"));

        let guide = dir.join("office.md").to_string_lossy().into_owned();
        assert!(format!("{rejected:?}").contains(&guide), "{rejected:?}");

        let shipped: Vec<_> = berth_tool_core::builtin::skill_files().collect();
        let skills = listed["result"]["skills"].as_array().unwrap_or_else(|| panic!("{listed}"));
        assert_eq!(skills.len(), 1);
        let skill: rmcp::model::Skill = serde_json::from_value(skills[0].clone()).unwrap();
        skill.validate().unwrap();
        assert_eq!(skills[0]["resources"].as_array().unwrap().len(), shipped.len());
        let texts: Vec<_> = contents.iter().map(|reply| reply["result"]["contents"][0]["text"].as_str().unwrap()).collect();
        assert_eq!(texts, shipped.iter().map(|(_, text)| *text).collect::<Vec<_>>());
        assert!(refused.iter().all(|reply| reply["error"].is_object()), "{refused:?}");
    }

    /// 启用的插件各是一个 skill，入口是 `usage.md`；停用、没有用法的不列，地址不能指到包里别的文件。
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn enabled_plugins_are_served_as_skills_on_demand() {
        let _lock = berth_tool_core::paths::TEST_ENV_LOCK
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let home = tempfile::tempdir().unwrap();
        let previous = std::env::var_os("BERTH_HOME");
        std::env::set_var("BERTH_HOME", home.path());
        let plugin = |id: &str, usage: Option<&str>| {
            let dir = home.path().join("tools").join(id);
            std::fs::create_dir_all(dir.join("skills/deep")).unwrap();
            let manifest = json!({ "protocol": "berth.tool/1", "id": id, "contributes": { "identity": { "name": id, "description": "From: the \"manifest\"" } } });
            std::fs::write(dir.join("tool.json"), manifest.to_string()).unwrap();
            if let Some(usage) = usage {
                std::fs::write(dir.join("usage.md"), usage).unwrap();
            }
        };
        plugin("draw", Some("---\nname: draw\ndescription: Draw things\n---\n\n# Draw\n"));
        std::fs::write(home.path().join("tools/draw/skills/deep/SKILL.md"), "---\ndescription: Deep\n---\n").unwrap();
        plugin("plain", Some("# Plain\n"));
        plugin("silent", None);
        plugin("off", Some("# Off\n"));
        // 名字不合 skill 规范：标准接口跳过它，不影响其他。
        plugin("odd_name", Some("# Odd\n"));
        berth_tool_core::plugins::set_enabled("off", false).unwrap();

        let ask = |method: &'static str, params: Value| async move {
            exchange(&[modern(method, "2026-07-28", params)]).await.remove(0)
        };
        let discovered = ask("server/discover", json!({})).await;
        let listed = ask("skills/list", json!({})).await;
        let read = |uri: &'static str| ask("resources/read", json!({ "uri": uri }));
        let draw = read("skill://draw/SKILL.md").await;
        let deep = read("skill://draw/skills/deep/SKILL.md").await;
        let plain = read("skill://plain/SKILL.md").await;
        // 内置入口写坏了，旁边的文件照样能读。
        let builtin = home.path().join("skills/berth");
        std::fs::create_dir_all(&builtin).unwrap();
        std::fs::write(builtin.join("SKILL.md"), "broken").unwrap();
        std::fs::write(builtin.join("todos.md"), "todos").unwrap();
        let todos = read("skill://berth/todos.md").await;
        let refused = [read("skill://off/SKILL.md").await, read("skill://draw/tool.json").await, read("skill://draw/../plain/usage.md").await];
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }

        let instructions = discovered["result"]["instructions"].as_str().unwrap();
        // 只说去哪查，不把名单塞给每个会话。
        assert!(instructions.contains("`berth tools list`"), "{instructions}");
        assert!(!instructions.contains("draw") && !instructions.contains("Draw things"), "{instructions}");
        let skills: Vec<rmcp::model::Skill> = serde_json::from_value(listed["result"]["skills"].clone()).unwrap();
        rmcp::model::validate_skills(&skills).unwrap();
        assert_eq!(skills.iter().map(|skill| skill.name()).collect::<Vec<_>>(), ["draw", "plain"]);
        let text = |reply: &Value| reply["result"]["contents"][0]["text"].as_str().unwrap_or_else(|| panic!("{reply}")).to_owned();
        assert_eq!(text(&draw), "---\nname: draw\ndescription: \"Draw things\"\n---\n\n# Draw\n");
        assert!(text(&deep).contains("Deep"));
        assert_eq!(text(&todos), "todos");
        assert_eq!(text(&plain), "---\nname: plain\ndescription: \"From: the \\\"manifest\\\"\"\n---\n\n# Plain\n");
        assert!(refused.iter().all(|reply| reply["error"].is_object()), "{refused:?}");
    }

    /// 每个会话都要付的部分：加新参数、新说明前先想能不能放到调用结果、报错或 skill 里。精简前是 15300 字。
    #[test]
    fn the_always_loaded_part_stays_small() {
        // 不算随用户目录变的部分（内置 skill 的路径、用户的要求）。
        let _lock = berth_tool_core::paths::TEST_ENV_LOCK
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let home = tempfile::tempdir().unwrap();
        let previous = std::env::var_os("BERTH_HOME");
        std::env::set_var("BERTH_HOME", home.path());
        let tools = tool_definitions();
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }
        let size: usize = tools.iter().map(|tool| tool.to_string().chars().count()).sum();
        assert!(size + INSTRUCTIONS.len() < 8_700, "{size}");
    }

    /// 用户的要求进每个会话，按主题附在对应说明后面，并能换掉工具说明；内置文件不用改。
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn the_users_own_rules_reach_every_session_and_win() {
        let _lock = berth_tool_core::paths::TEST_ENV_LOCK
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let home = tempfile::tempdir().unwrap();
        let previous = std::env::var_os("BERTH_HOME");
        std::env::set_var("BERTH_HOME", home.path());
        let (skill, guides) = (home.path().join("skills/berth"), home.path().join("guides"));
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::create_dir_all(&guides).unwrap();
        for (name, text) in berth_tool_core::builtin::skill_files() {
            std::fs::write(skill.join(name), text).unwrap();
        }
        let ask = |method: &'static str, params: Value| async move {
            exchange(&[modern(method, "2026-07-28", params)]).await.remove(0)
        };
        let before = (tool_definitions(), ask("server/discover", json!({})).await);
        std::fs::write(guides.join("guide.md"), "Submit issues with gh.").unwrap();
        std::fs::write(guides.join("doctor.md"), "Reports in English.").unwrap();
        std::fs::write(guides.join("tools.md"), "# Mine\n\n## berth_office\n\nMy words.\n\nMore.\n\n## berth_list\n").unwrap();
        // 不对应任何内置说明的文件不会让 Agent 去读。
        std::fs::write(guides.join("notes.md"), "x").unwrap();
        let after = (tool_definitions(), ask("server/discover", json!({})).await);
        let doctor = ask("resources/read", json!({ "uri": "skill://berth/doctor.md" })).await;
        let first = skills::read_first("doctor.md");
        match previous {
            Some(value) => std::env::set_var("BERTH_HOME", value),
            None => std::env::remove_var("BERTH_HOME"),
        }

        let instructions = |reply: &Value| reply["result"]["instructions"].as_str().unwrap().to_owned();
        assert!(!instructions(&before.1).contains("own rules"));
        let text = instructions(&after.1);
        let own = guides.join("doctor.md").to_string_lossy().into_owned();
        assert!(text.contains("Submit issues with gh.") && text.contains(&own) && !text.contains("notes.md"), "{text}");
        let described = |tools: &[Value], name: &str| {
            tools.iter().find(|tool| tool["name"] == name).unwrap()["description"].as_str().unwrap().to_owned()
        };
        assert_eq!(described(&after.0, "berth_office"), "My words.\n\nMore.");
        assert_eq!(described(&after.0, "berth_browser"), described(&before.0, "berth_browser"));
        // 空的一节不会把说明清空；`instructions` 到不了模型的客户端从这里知道有用户的要求。
        assert!(described(&after.0, "berth_list").starts_with("Start here") && described(&after.0, "berth_list").contains(&own));
        let doctor = doctor["result"]["contents"][0]["text"].as_str().unwrap();
        assert!(doctor.trim_end().ends_with("Reports in English.") && doctor.contains("以这里为准"), "{doctor}");
        assert!(first.contains(&own), "{first}");
    }

    #[tokio::test]
    async fn mcp_tools_list_exposes_valid_schemas() {
        let reply = handle_message(r#"{"jsonrpc":"2.0","id":"list","method":"tools/list"}"#)
            .await
            .unwrap();
        let parsed: Value = serde_json::from_str(&reply).unwrap();
        let tools = parsed["result"]["tools"].as_array().unwrap();
        let mut names = std::collections::HashSet::new();
        for tool in tools {
            let name = tool["name"].as_str().unwrap();
            assert!(names.insert(name), "duplicate tool name: {name}");
            assert!(!tool["description"].as_str().unwrap().is_empty());
            assert_eq!(tool["inputSchema"]["type"], "object");
            assert!(tool["annotations"]["readOnlyHint"].is_boolean(), "{name}");
            if name.starts_with("berth_terminal_") {
                assert_eq!(tool["inputSchema"]["properties"]["device"]["type"], "string", "{name}");
            }
        }
        // 每个会话都要带着这份清单：只留 Agent 自己做不到的，其余走 `berth` 命令，也不留暗门。
        let kept = ["berth_browser", "berth_doctor", "berth_list", "berth_office", "berth_sessions", "berth_terminal_capture", "berth_terminal_send"];
        assert_eq!(names, kept.into());
        for gone in ["berth_open_file", "berth_terminal_create", "berth_knowledge_note", "berth_task_create", "berth_group_post", "todo_update", "berth_source_capture", "berth_office_edit"] {
            assert!(call_tool(gone, json!({})).await.is_none(), "{gone}");
        }
    }

    #[tokio::test]
    async fn bad_arguments_are_tool_errors_and_unknown_tools_protocol_errors() {
        let missing = r#"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"berth_office","arguments":{"action":"read"}}}"#;
        let reply: Value = serde_json::from_str(&handle_message(missing).await.unwrap()).unwrap();
        assert_eq!(reply["result"]["isError"], true);
        assert!(reply["result"]["content"][0]["text"].as_str().unwrap().contains("path"));

        // 未知工具 → JSON-RPC -32602
        let unknown_req = json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": { "name": "berth_nonexistent", "arguments": {} }
        });
        let unknown_reply = handle_message(&unknown_req.to_string()).await.unwrap();
        let unknown_parsed: Value = serde_json::from_str(&unknown_reply).unwrap();
        assert_eq!(unknown_parsed["error"]["code"], -32602);
    }
}
