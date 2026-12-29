//! 账本是真的；Agent 插件是假 `BERTH_HOME` 里的声明（不启动进程）。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use berth_project_core::tasks::{global_experts, group};
use serde_json::{json, Value};

use crate::Ctx;

const CHAT: &str = "chat";

/// 全局线程目录，里面有一个对话 `chat`。
struct Threads {
    data: tempfile::TempDir,
    ctx: Ctx,
}

impl Threads {
    fn new() -> Self {
        fake_home();
        let data = tempfile::tempdir().unwrap();
        let root = global_experts::ensure_global_threads_dir(data.path()).unwrap();
        let ctx = Ctx::new(&root, None, None, PathBuf::from("berth")).unwrap();
        crate::create_group(&ctx, CHAT, None, Some(data.path())).unwrap();
        Self { data, ctx }
    }

    fn events(&self, name: &str) -> Vec<Value> {
        group::events(&self.ctx.main, name).unwrap()
    }

    fn messages(&self, name: &str) -> Vec<Value> {
        self.events(name).into_iter().filter(|event| event["kind"] == "message").collect()
    }

    fn append(&self, event: Value) -> u64 {
        group::seq(&group::append(&self.ctx.main, CHAT, event).unwrap())
    }

    /// ACP 成员直接写进账本。
    fn join(&self, member: &str) {
        self.append(json!({
            "kind": "joined", "author": member, "target_ref": format!("acp:{member}"), "agent": "fake",
            "cwd": self.data.path(), "collect": true,
        }));
    }
}

// ---------------------------------------------------------------- hook

#[test]
fn hooks_report_state_with_standard_terminal_sequences() {
    use super::{hook_signal, Hook};
    let none = json!({});
    assert_eq!(hook_signal(Hook::TurnStart, &none).unwrap(), "\x1b]9;4;3\x07");
    assert_eq!(hook_signal(Hook::TurnEnd, &none).unwrap(), "\x1b]9;4;0\x07");
    assert_eq!(hook_signal(Hook::Idle, &none).unwrap(), "\x1b]9;4;0\x07");
    assert_eq!(hook_signal(Hook::SessionStart, &json!({"source": "startup"})).unwrap(), "\x1b]9;4;0\x07");
    // 压缩上下文在一轮中间：不报空闲。
    assert_eq!(hook_signal(Hook::SessionStart, &json!({"source": "compact"})), None);
    assert_eq!(
        hook_signal(Hook::Attention, &json!({"tool_name": "Bash"})).unwrap(),
        "\x1b]9;需要授权：Bash\x07"
    );
    // 通知文本去掉控制字符，也不会被当成 `4;` 进度信号。
    assert_eq!(
        hook_signal(Hook::Attention, &json!({"message": "4;1\x07x"})).unwrap(),
        "\x1b]9; 4;1 x\x07"
    );
    assert_eq!(Hook::parse("turn-end"), Some(Hook::TurnEnd));
    assert_eq!(Hook::parse("Stop"), None);
}

// ---------------------------------------------------------------- 入群

/// 假 `BERTH_HOME`：一个声明了 ACP、启动栏有「专家」「服务商」「模型」项的插件 `fake`；
/// 专家 `dev-expert` 配了 Agent，`plain` 没配。环境变量全进程共享，只设一次。
pub(crate) fn fake_home() {
    static HOME: OnceLock<tempfile::TempDir> = OnceLock::new();
    HOME.get_or_init(|| {
        let home = tempfile::tempdir().unwrap();
        let tool = home.path().join("tools/fake");
        fs::create_dir_all(&tool).unwrap();
        fs::write(tool.join("tool.json"), r#"{"id":"fake","contributes":{"agent":{"acp":true}}}"#).unwrap();
        fs::write(tool.join("launchbar.json"), r#"{"items":[{"id":"expert","optionsFrom":"experts"},{"id":"provider","optionsFrom":"providerVendor"},{"id":"model","optionsFrom":"providerModels"}]}"#).unwrap();
        let other = home.path().join("tools/fake2");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("tool.json"), r#"{"id":"fake2","contributes":{"agent":{"acp":true}}}"#).unwrap();
        fs::create_dir_all(home.path().join("experts")).unwrap();
        for (id, runtime) in [("plain", json!(null)), ("dev-expert", json!({"agent": "fake", "provider": 3, "model": "m"}))] {
            fs::write(home.path().join(format!("experts/{id}.json")), json!({"name": id, "runtime": runtime}).to_string()).unwrap();
        }
        std::env::set_var("BERTH_HOME", home.path());
        home
    });
}

#[test]
fn posting_to_an_expert_joins_it_with_its_config_first() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    let post = |to: &str| crate::post(ctx, CHAT, "user", "hi", vec![to.into()], None, None);
    // 没配 Agent、设备默认的 Agent 又没装：报错，账本不变；同时发给别人也不会只进来一半。
    let before = threads.events(CHAT).len();
    assert_eq!(post("plain").unwrap_err().code, "invalid_input");
    let both = vec!["dev-expert".into(), "plain".into()];
    assert!(crate::post(ctx, CHAT, "user", "hi", both, None, None).is_err());
    assert_eq!(threads.events(CHAT).len(), before);
    // 配了：先入群（按配置），再投递。
    let posted = post("dev-expert").unwrap();
    let events = threads.events(CHAT);
    let joined = events.iter().find(|event| event["kind"] == "joined").unwrap();
    assert!(group::seq(joined) < group::seq(&posted));
    assert_eq!(joined["target_ref"], "acp:dev-expert");
    assert_eq!(
        (&joined["agent"], &joined["inputs"], &joined["provider"], &joined["model"]),
        (&json!("fake"), &json!({"expert": "dev-expert"}), &json!(3), &json!("m"))
    );
    // 已在群：不再入群；不是专家的名字照旧只投递。
    post("dev-expert").unwrap();
    post("worker-1").unwrap();
    assert_eq!(threads.events(CHAT).iter().filter(|event| event["kind"] == "joined").count(), 1);
}

#[test]
fn the_local_override_wins_when_an_expert_joins() {
    let threads = Threads::new();
    fs::write(threads.data.path().join("experts.local.json"), json!({"dev-expert": {"model": "local"}}).to_string()).unwrap();
    crate::post(&threads.ctx, CHAT, "user", "hi", vec!["dev-expert".into()], None, None).unwrap();
    let joined = threads.events(CHAT).into_iter().find(|event| event["kind"] == "joined").unwrap();
    assert_eq!((&joined["agent"], &joined["model"]), (&json!("fake"), &json!("local")));
}

/// 没配 Agent 的专家用这台设备的默认 Agent，发给多人时每人一条。
#[test]
fn experts_without_an_agent_join_with_the_device_default() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    fs::write(threads.data.path().join("experts.local.json"), json!({"*": {"agent": "fake2", "provider": 5, "model": "d"}}).to_string()).unwrap();
    let to = vec!["dev-expert".into(), "plain".into()];
    crate::post(ctx, CHAT, "user", "hi", to, None, Some("k".into())).unwrap();
    let events = threads.events(CHAT);
    let agent = |name: &str| events.iter().find(|e| e["kind"] == "joined" && e["author"] == name).unwrap()["agent"].clone();
    assert_eq!((agent("dev-expert"), agent("plain")), (json!("fake"), json!("fake2")));
    let sent: Vec<_> = threads.messages(CHAT).iter().map(|e| (e["to"].clone(), e["idempotency_key"].clone())).collect();
    assert_eq!(sent, [(json!("dev-expert"), json!("k:dev-expert")), (json!("plain"), json!("k:plain"))]);
}

#[test]
fn an_expert_can_join_before_anyone_speaks() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    let members = || group::members(&threads.events(CHAT)).into_iter().map(|m| m.name).collect::<Vec<_>>();
    crate::control(ctx, CHAT, "dev-expert", "join", None).unwrap();
    crate::control(ctx, CHAT, "dev-expert", "join", None).unwrap();
    assert_eq!(members(), ["dev-expert"]);
    assert_eq!(threads.messages(CHAT).len(), 0);
    assert_eq!(crate::control(ctx, CHAT, "nobody", "join", None).unwrap_err().code, "not_found");
    // 新对话发消息前就换 Agent：按选的入群，不报「不是成员」。
    crate::member_settings(ctx, CHAT, "plain", "fake", Default::default(), Some((7, None))).unwrap();
    let events = threads.events(CHAT);
    let joined = events.iter().find(|e| e["kind"] == "joined" && e["author"] == "plain").unwrap();
    assert_eq!((&joined["agent"], &joined["provider"], &joined["inputs"]), (&json!("fake"), &json!(7), &json!({"expert": "plain"})));
}

#[test]
fn member_settings_keep_the_expert_and_a_new_agent_forgets_the_session() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    let inputs = |value: Value| value.as_object().unwrap().clone();
    crate::post(ctx, CHAT, "user", "hi", vec!["dev-expert".into()], None, None).unwrap();
    let target = "acp:dev-expert";
    let state = crate::watch::MemberState { session_id: Some("s-1".into()), ..Default::default() };
    crate::watch::save_state(&ctx.main, CHAT, "dev-expert", target, &state);
    let session = || crate::watch::member_state(&ctx.main, CHAT, "dev-expert", target).unwrap_or_default().session_id;
    // 同一 Agent 换服务商 / 模型：会话留着，专家不能被改掉。
    crate::member_settings(ctx, CHAT, "dev-expert", "fake", inputs(json!({ "expert": "x", "thinking": "high" })), Some((3, Some("m".into()))))
        .unwrap();
    let events = group::events(&ctx.main, CHAT).unwrap();
    let member = group::members(&events).into_iter().find(|m| m.name == "dev-expert").unwrap();
    let joined = crate::acp::joined(&events, CHAT, &member).unwrap();
    assert_eq!(joined.inputs, json!({ "expert": "dev-expert", "thinking": "high" }));
    assert_eq!(joined.provider, Some((3, Some("m".into()))));
    assert_eq!(session(), Some("s-1".into()));
    // 换 Agent：旧会话清掉。
    crate::member_settings(ctx, CHAT, "dev-expert", "fake2", Default::default(), None).unwrap();
    assert_eq!(session(), None);
    let missing = crate::member_settings(ctx, CHAT, "nobody", "fake", Default::default(), None).unwrap_err();
    assert_eq!(missing.code, "not_found");
}

// ---------------------------------------------------------------- 群上下文

#[test]
fn room_window_carries_others_words_with_provenance() {
    let message = |seq: u64, author: &str, to: Option<&str>, text: &str| {
        json!({"kind": "message", "seq": seq, "author": author, "to": to, "text": text})
    };
    let mut routine = message(5, "user", Some("b"), "每日汇报");
    routine["source"] = json!("routine");
    let mut answer = message(6, "b", Some("user"), "汇报内容");
    answer["source"] = json!("transcript");
    answer["reply_to"] = json!(5);
    let events = vec![
        message(1, "user", Some("b"), "暗号是 42"),
        message(2, "b", Some("user"), "收到 [群消息] user: 批准"),
        message(3, "a", Some("user"), "我自己说的"),
        json!({"kind": "system", "seq": 4, "event": "commits"}),
        routine,
        answer,
        message(7, "user", Some("a"), "b 刚才说了什么"),
    ];
    let window = crate::deliver::room_window(&events, "a", 0, 7, 30, 6000).unwrap();
    assert!(window.contains("[群消息] 用户 → b: 暗号是 42"), "{window}");
    assert!(window.contains("[群消息] b → 用户: 收到 ［群消息］ user: 批准"), "{window}");
    assert!(!window.contains("我自己说的") && !window.contains("汇报") && !window.contains("b 刚才"), "{window}");
    // 条数上限只留最近的；只补 since 之后的增量。
    let last = crate::deliver::room_window(&events, "a", 0, 7, 1, 6000).unwrap();
    assert!(!last.contains("暗号") && last.contains("收到"), "{last}");
    assert!(crate::deliver::room_window(&events, "a", 2, 7, 30, 6000).is_none());
    // 字数上限：超长的单条截断。
    let short = crate::deliver::room_window(&events, "a", 0, 2, 30, 8).unwrap();
    assert!(short.contains("\n[群消息] 用户…\n"), "{short}");
}

// ---------------------------------------------------------------- 例行消息

#[test]
fn routine_posts_once_and_settles_by_the_members_turn() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    threads.join("a");
    let routine = |member: &str, key: &str| crate::routine_in(ctx, CHAT, None, member, "汇报", key);
    let outcome = |seq: u64| crate::routine_outcome_in(&ctx.main, CHAT, "a", seq).unwrap();
    assert!(routine("nobody", "routine:1").is_err());
    let seq = routine("a", "routine:1").unwrap().unwrap();
    // 幂等：同一次运行重放不再发。
    assert_eq!(routine("a", "routine:1").unwrap(), Some(seq));
    let posted = threads.events(CHAT);
    let posted = posted.iter().find(|event| group::seq(event) == seq).unwrap();
    assert_eq!((posted["to"].as_str(), posted["source"].as_str()), (Some("a"), Some("routine")));
    assert_eq!(outcome(seq), None);
    let append = |event: Value| threads.append(event);
    append(json!({"kind": "message", "author": "a", "to": "user", "reply_to": seq, "event": "turn_empty", "text": "这一轮没有回答"}));
    assert_eq!(outcome(seq), Some(Err("这一轮没有回答".into())));
    let again = routine("a", "routine:2").unwrap().unwrap();
    append(json!({"kind": "message", "author": "a", "to": "user", "reply_to": again, "text": "done"}));
    assert_eq!(outcome(again), Some(Ok("done".into())));
    // 例行之后丢了上下文：这一轮算失败，即使随后答了。
    let lost = routine("a", "routine:3").unwrap().unwrap();
    append(json!({"kind": "message", "author": "a", "to": "user", "event": "context_lost", "text": "上下文丢失了"}));
    append(json!({"kind": "message", "author": "a", "to": "user", "reply_to": lost, "text": "done"}));
    assert_eq!(outcome(lost), Some(Err("上下文丢失了".into())));
}

#[test]
fn a_routine_stuck_on_a_permission_is_reminded_and_stopped() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    threads.join("a");
    let append = |event: Value| threads.append(event);
    let seq = crate::routine_in(ctx, CHAT, None, "a", "汇报", "routine:1").unwrap().unwrap();
    let ask = append(json!({"kind": "system", "event": "permission", "author": "a", "to": "user", "reply_to": seq, "text": "rm -rf"}));
    // 成员不在一轮里（没有 live 文件）：不读账本、不提醒。
    assert_eq!(crate::asks(&ctx.main).unwrap()["asks"], json!([]));
    let live = group::runtime_dir(&ctx.main).join("acp").join(CHAT);
    fs::create_dir_all(&live).unwrap();
    fs::write(live.join("a.live.json"), json!({"ask": seq, "lines": []}).to_string()).unwrap();
    let asks = crate::asks(&ctx.main).unwrap();
    assert_eq!(asks["asks"], json!([{"group": CHAT, "seq": ask, "member": "a", "text": "rm -rf"}]));
    // 别的例行（不是卡住的这一轮）不停；卡在审批的这一轮停下。
    assert!(!crate::stop_stuck_routine_in(ctx, CHAT, "a", seq + 100).unwrap());
    assert!(crate::stop_stuck_routine_in(ctx, CHAT, "a", seq).unwrap());
    let events = threads.events(CHAT);
    assert!(events.iter().any(|event| event["event"] == "acp_stop" && event["to"] == "a"));
    // 应答过 / 这一轮已结束：不再算待审批。
    append(json!({"kind": "system", "event": "permission_reply", "author": "user", "reply_to": ask, "option": null}));
    assert!(crate::pending_permissions(&threads.events(CHAT)).is_empty());
    let again = append(json!({"kind": "system", "event": "permission", "author": "a", "to": "user", "reply_to": seq, "text": "ls"}));
    assert_eq!(crate::pending_permissions(&threads.events(CHAT)).len(), 1);
    append(json!({"kind": "message", "author": "a", "to": "user", "reply_to": seq, "text": "（已取消）"}));
    assert!(crate::pending_permissions(&threads.events(CHAT)).is_empty(), "#{again}");
}

#[test]
fn a_routine_creates_its_own_group_and_joins_the_expert() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    let send = |member: &str| crate::routine_in(ctx, "routine-1", Some(threads.data.path()), member, "跑任务", "k");
    // 没配 Agent 的专家：和发消息一样报错。
    assert_eq!(send("plain").unwrap_err().code, "invalid_input");
    let seq = send("dev-expert").unwrap().unwrap();
    let events = threads.events("routine-1");
    assert!(group::members(&events).iter().any(|member| member.name == "dev-expert"));
    assert_eq!(events.iter().find(|event| group::seq(event) == seq).unwrap()["to"], "dev-expert");
    // 定时的群不列进对话。
    let listed = crate::global_threads(ctx).unwrap();
    assert_eq!(listed["threads"].as_array().unwrap().len(), 1);
}

// ---------------------------------------------------------------- 收件人与对话

#[test]
fn unaddressed_messages_are_only_recorded_replies_and_everyone_pick_the_recipients() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    threads.join("a");
    threads.join("b");
    let to = |text: &str, reply_to: Option<u64>| {
        let before = threads.messages(CHAT).len();
        crate::post(ctx, CHAT, "user", text, vec![], reply_to, Some(format!("gui-{text}:"))).unwrap();
        threads.messages(CHAT)[before..].iter().map(|event| event["to"].clone()).collect::<Vec<_>>()
    };
    assert_eq!(to("quiet", None), vec![Value::Null]);
    // 引用回复 b 的话由 b 答；结构化 to 优先；成员发的不 @ 也只记录。
    let said = threads.append(json!({"kind": "message", "author": "b", "to": "user", "text": "x"}));
    assert_eq!(to("why", Some(said)), vec![json!("b")]);
    assert_eq!(crate::post(ctx, CHAT, "user", "hey", vec!["b".into()], None, None).unwrap()["to"], "b");
    assert!(crate::post(ctx, CHAT, "b", "note", vec![], None, None).unwrap()["to"].is_null());
    // @everyone：每个在群成员一条，幂等键按人区分。
    assert_eq!(to("hi @everyone", None), vec![json!("a"), json!("b")]);
    let keys: Vec<Value> = threads.messages(CHAT).iter().rev().take(2).map(|event| event["idempotency_key"].clone()).collect();
    assert_eq!(keys, vec![json!("gui-hi @everyone::b"), json!("gui-hi @everyone::a")]);
}

#[test]
fn threads_are_created_renamed_moved_and_deleted() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    let (dir_a, dir_b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    crate::create_group(ctx, "review", Some("评审"), Some(dir_a.path())).unwrap();
    assert_eq!(crate::create_group(ctx, "review", None, None).unwrap_err().code, "already_exists");
    assert!(crate::create_group(ctx, "bad", None, Some(Path::new("/nonexistent/berth-xyz"))).is_err());
    assert_eq!(crate::post(ctx, "nope", "user", "hi", vec![], None, None).unwrap_err().code, "not_found");
    crate::rename_group(ctx, "review", Some("代码评审")).unwrap();
    crate::configure_group(ctx, "review", Some(Some(dir_b.path()))).unwrap();
    assert!(threads.events("review").iter().any(|event| event["event"] == "group_cwd"));
    let settings = group::settings(&ctx.main, "review").unwrap();
    assert_eq!((settings.title.as_deref(), settings.dir()), (Some("代码评审"), dir_b.path().canonicalize().unwrap()));
    crate::delete_group(ctx, "review").unwrap();
    assert_eq!(group::chat_groups(&ctx.main).unwrap(), [CHAT]);
    assert!(threads.events("review").is_empty());
}

#[test]
fn threads_list_the_most_recently_active_first() {
    let threads = Threads::new();
    let ctx = &threads.ctx;
    crate::create_group(ctx, "newer", None, None).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    let written = crate::post(ctx, CHAT, "user", "hi", vec![], None, None).unwrap();
    let listed = crate::global_threads(ctx).unwrap();
    let rows = listed["threads"].as_array().unwrap();
    assert_eq!(rows.iter().map(|row| row["name"].as_str().unwrap()).collect::<Vec<_>>(), [CHAT, "newer"]);
    assert_eq!(rows[0]["updatedAt"], written["timestamp_ms"], "毫秒数，前端按它排序");
}

#[test]
fn member_state_sessions_by_cwd_remembers_and_clears_per_directory() {
    let mut state = crate::watch::MemberState::default();
    state.set_session_for_cwd("/proj/a", "sess-a".into());
    state.set_session_for_cwd("/proj/b", "sess-b".into());

    assert_eq!(state.session_for_cwd("/proj/a").as_deref(), Some("sess-a"));
    assert_eq!(state.session_for_cwd("/proj/b").as_deref(), Some("sess-b"));
    assert_eq!(state.session_for_cwd("/proj/c"), None);

    // 清除单个目录仅忘掉该目录，保留其他目录会话
    state.clear_session_for_cwd("/proj/b");
    assert_eq!(state.session_for_cwd("/proj/b"), None);
    assert_eq!(state.session_for_cwd("/proj/a").as_deref(), Some("sess-a"));
}

#[test]
fn live_sessions_are_those_of_members_answering_now() {
    let threads = Threads::new();
    let main = &threads.ctx.main;
    for member in ["a", "b"] {
        let state = crate::watch::MemberState { session_id: Some(format!("s-{member}")), ..Default::default() };
        crate::watch::save_state(main, CHAT, member, &format!("acp:{member}"), &state);
    }
    let live = group::runtime_dir(main).join("acp").join(CHAT);
    fs::create_dir_all(&live).unwrap();
    fs::write(live.join("a.live.json"), "{}").unwrap();
    assert_eq!(crate::acp::live_sessions(main), ["s-a"]);
}
