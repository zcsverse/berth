//! 独立 CLI 进程覆盖真实 Hub 控制面；只使用临时目录和回环端口。
#![cfg(unix)]

use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use berth_mesh::MeshMembership;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::time::timeout;

const LIMIT: Duration = Duration::from_secs(20);
const START: &[&str] = &[
    "hub",
    "start",
    "--bind",
    "127.0.0.1:0",
    "--relay-bind",
    "127.0.0.1:0",
];

fn cli(dir: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_berth"));
    cmd.env_clear()
        .current_dir(dir)
        .env("HOME", dir)
        .env("BERTH_DATA_DIR", dir)
        .env("TMPDIR", dir)
        .args(args)
        .arg("--data-dir")
        .arg(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd
}

async fn run(dir: &Path, args: &[&str]) -> Vec<u8> {
    let output = timeout(LIMIT, cli(dir, args).output())
        .await
        .expect("CLI 超时")
        .expect("启动 CLI");
    // 参数和输出可能含有入网令牌，断言只显示命令名与退出状态。
    assert!(
        output.status.success(),
        "{} {}: {}",
        args[0],
        args[1],
        output.status
    );
    output.stdout
}

async fn json(dir: &Path, args: &[&str]) -> Value {
    serde_json::from_slice(&run(dir, args).await).expect("CLI 返回 JSON")
}

async fn start_hub(dir: &Path) -> (Child, String, String) {
    let mut child = cli(dir, START).spawn().expect("启动隔离 Hub");
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let (id, addr) = timeout(LIMIT, async {
        let mut id = None;
        let mut api_addr = None;
        while let Some(line) = lines.next_line().await.unwrap() {
            let line = line.trim();
            if let Some(node) = line.strip_prefix("node_id:") {
                id = Some(node.trim().to_owned());
            }
            if let Some(api) = line.strip_prefix("api:") {
                let addr = api.trim().parse::<SocketAddr>().unwrap();
                assert_eq!(addr.ip(), Ipv4Addr::LOCALHOST);
                assert_ne!(addr.port(), 0);
                api_addr = Some(addr);
            }
            if line.starts_with("data_dir:") {
                return (id.expect("Hub 身份"), api_addr.expect("Hub API 地址"));
            }
        }
        panic!("Hub 未就绪即退出");
    })
    .await
    .expect("等待 Hub 就绪超时");
    (child, id, format!("http://{addr}"))
}

async fn join(hub: &Path, dir: &Path, url: &str) -> String {
    let issued = json(hub, &["hub", "token", "create", "--ttl", "120", "--json"]).await;
    let token = issued["token"].as_str().expect("短期入网码");
    // 两台设备故意同名，授权与撤销均必须精确绑定设备 ID。
    let result = json(
        dir,
        &[
            "mesh", "join", url, "--token", token, "--name", "desktop", "--json",
        ],
    )
    .await;
    assert_eq!(result["joined"], true);
    result["node_id"].as_str().unwrap().to_owned()
}

async fn assert_role(dir: &Path, id: &str, expected: bool) {
    let status = json(dir, &["mesh", "status", "--json"]).await;
    let peer = status["peers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["node_id"] == id)
        .expect("成员应在运行中 Hub 的设备列表中");
    assert_eq!(peer["controller"], expected);
}

#[tokio::test]
async fn hub_membership_and_permissions_survive_restart() {
    let hub = tempfile::tempdir().unwrap();
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let (hub, a, b) = (hub.path(), a.path(), b.path());
    let (mut server, original_id, url) = start_hub(hub).await;
    let initial = json(hub, &["hub", "status", "--json"]).await;
    assert_eq!(initial["process_state"], "running");
    assert_eq!(initial["total_devices"], 0);
    // 不同随机端口也不能由两个进程同时占用同一份 Hub 身份。
    let duplicate = timeout(LIMIT, cli(hub, START).output())
        .await
        .expect("重复启动应被立即拒绝")
        .unwrap();
    assert!(!duplicate.status.success());

    let first = join(hub, a, &url).await;
    assert_role(a, &first, false).await;
    let second = join(hub, b, &url).await;
    assert_ne!(first, second);

    run(hub, &["hub", "controller", &first]).await;
    assert_role(b, &first, true).await;
    assert_role(a, &second, false).await;
    timeout(LIMIT, server.kill()).await.unwrap().unwrap();

    let stopped = json(hub, &["hub", "status", "--json"]).await;
    assert_eq!(stopped["process_state"], "stopped");
    assert_eq!(stopped["total_devices"], 2);
    let (mut server, restarted_id, url) = start_hub(hub).await;
    assert_eq!(original_id, restarted_id);
    // 端口按要求随机分配。只更新隔离实例的控制面地址，不重新入网或更换凭据。
    for dir in [a, b] {
        let mut membership = MeshMembership::load(dir).unwrap().unwrap();
        assert_eq!(
            membership.hub_node_id.as_deref(),
            Some(restarted_id.as_str())
        );
        membership.hub_url = url.clone();
        membership.save(dir).unwrap();
    }
    assert_role(b, &first, true).await;
    run(hub, &["hub", "controller", &first, "--off"]).await;
    assert_role(a, &first, false).await;
    run(hub, &["hub", "revoke", &second]).await;
    let rejected = json(b, &["mesh", "status", "--json"]).await;
    assert!(rejected["hub_error"]
        .as_str()
        .is_some_and(|e| e.contains("401")));
    assert!(rejected["peers"].as_array().unwrap().is_empty());
    assert_role(a, &first, false).await;
    let summary = json(hub, &["hub", "status", "--json"]).await;
    assert_eq!(summary["process_state"], "running");
    assert_eq!(summary["total_devices"], 1);
    timeout(LIMIT, server.kill()).await.unwrap().unwrap();
}

/// 导入和日常访问共用真实目录、SQLite 缓存和 Hub，原文件始终不参与后续写入。
#[tokio::test]
async fn knowledge_and_personal_import_preview_retry_and_offline() {
    use berth_mesh::{hub::{HubConfig, HubServer}, join_hub, HubSyncEngine};
    use berth_project_core::{local_import::import_local_light_assets, tasks::personal::hub::run};
    use serde_json::json;
    let home = tempfile::tempdir().unwrap();
    let local = tempfile::tempdir().unwrap();
    let root = local.path();
    let addr = "127.0.0.1:0".parse().unwrap();
    let server = HubServer::start(HubConfig::new(addr,addr,home.path().to_owned())).await.unwrap();
    let token = server.store().create_token(None, None).unwrap().token;
    join_hub(root, &format!("http://{}", server.api_addr()), &token,"import","0.42.4").await.unwrap();
    let engine = HubSyncEngine::open(root, Default::default()).unwrap();
    engine.sync_once().await.unwrap();
    std::fs::create_dir_all(root.join("spaces/1/knowledge")).unwrap();
    std::fs::create_dir_all(root.join("personal")).unwrap();
    let note = root.join("spaces/1/knowledge/note.md");
    std::fs::write(&note, "unchanged").unwrap();
    let stale = import_local_light_assets(root, &engine,true,None).await.unwrap();
    let file = root.join("personal/item.md");
    let original = "---\ntitle: 试验\ntype: 提醒\n---\n待办正文";
    std::fs::write(&file,original).unwrap();
    assert!(import_local_light_assets(root,&engine,false,Some(&stale.preview)).await.is_err());
    assert!(engine.list_catalog(None).is_empty());
    let preview = import_local_light_assets(root,&engine,true,None).await.unwrap();
    let first = import_local_light_assets(root,&engine,false,Some(&preview.preview)).await.unwrap();
    assert_eq!(first.created,2);
    let list = run(&engine,"list",&json!({})).await.unwrap();
    let item = &list["items"][0];
    assert_eq!(item["markdown"],"待办正文");
    run(&engine,"toggle",&json!({"id":item["id"],"checked":true})).await.unwrap();
    let retry = import_local_light_assets(root,&engine,false,Some(&preview.preview)).await.unwrap();
    assert_eq!(retry.skipped,2);
    drop(engine);
    let offline = HubSyncEngine::open(root,Default::default()).unwrap();
    assert!(offline.status().readonly);
    assert_eq!(offline.search_knowledge("UNCHANGED").len(),1);
    let list = run(&offline,"list",&json!({})).await.unwrap();
    assert!(list["items"][0]["done"].is_string());
    assert!(run(&offline,"remove",&json!({"id":item["id"]})).await.is_err());
    assert_eq!(std::fs::read_to_string(file).unwrap(),original);
}
