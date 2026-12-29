//! Hub 轻量同步底座端到端集成测试（覆盖权威存储、增量目录流、304 按需读取、乐观锁冲突、软删除墓碑、SSE 实时推送与严格鉴权）。

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use berth_mesh::hub::{HubConfig, HubServer};
use berth_mesh::protocol::{
    GetItemOutcome, JoinRequest, SyncConflict, SyncKind, WriteItemOutcome,
};
use berth_mesh::{HubClient, NodeIdentity, SyncStreamEvent};
use serde_json::{json, Value};

fn loopback_ephemeral() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

async fn start_test_hub(data_dir: &std::path::Path) -> (HubServer, HubClient, String) {
    let hub = HubServer::start(HubConfig::new(
        loopback_ephemeral(),
        loopback_ephemeral(),
        data_dir.to_path_buf(),
    ))
    .await
    .expect("start hub");
    let client = HubClient::new(format!("http://{}", hub.api_addr())).expect("hub client");
    let token = hub
        .store()
        .create_token(Some("sync-test".into()), Some(3600))
        .expect("create token")
        .token;
    (hub, client, token)
}

async fn join_device(client: &HubClient, token: &str, name: &str) -> (String, String) {
    let identity = NodeIdentity::generate();
    let node_id = identity.node_id().to_string();
    let joined = client
        .join(&JoinRequest {
            token: token.to_owned(),
            node_id: node_id.clone(),
            name: name.to_owned(),
            os: "linux".into(),
            arch: "x86_64".into(),
            version: "0.42.0".into(),
        })
        .await
        .expect("join device");
    (node_id, joined.credential)
}

#[tokio::test]
async fn sync_full_lifecycle_304_conflict_tombstone_and_no_body_in_changes() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (hub, client, token) = start_test_hub(dir.path()).await;
    let (node_a, cred_a) = join_device(&client, &token, "device-a").await;
    let (node_b, cred_b) = join_device(&client, &token, "device-b").await;

    // 1. 新建资源（base_rev = 0），支持 4 类 kind。
    let secret_body_marker = "SUPER_LARGE_BODY_NEVER_IN_CATALOG_987654321";
    let created = match client
        .put_item(
            &cred_a,
            SyncKind::Task,
            "task:alpha",
            0,
            json!({"title": "实现轻量同步", "status": "in_progress"}),
            json!({"markdown": secret_body_marker}),
        )
        .await
        .expect("put task")
    {
        WriteItemOutcome::Applied(h) => h,
        other => panic!("expected Applied, got {other:?}"),
    };
    assert_eq!(created.kind, SyncKind::Task);
    assert_eq!(created.id, "task:alpha");
    assert_eq!(created.revision, 1);
    assert_eq!(created.seq, 1);
    assert_eq!(created.updated_by, node_a);
    assert!(!created.deleted);

    let created_note = match client
        .put_item(
            &cred_b,
            SyncKind::Todo,
            "note-1",
            0,
            json!({"title": "架构备忘"}),
            json!({"content": "NOTE_BODY_ONLY_ON_DEMAND"}),
        )
        .await
        .expect("put todo")
    {
        WriteItemOutcome::Applied(h) => h,
        other => panic!("expected Applied, got {other:?}"),
    };
    assert_eq!(created_note.seq, 2);
    assert_eq!(created_note.updated_by, node_b);

    // 2. 按需读取：未带版本号返回完整正文。
    match client
        .get_item(&cred_b, SyncKind::Task, "task:alpha", None)
        .await
        .expect("get task")
    {
        GetItemOutcome::Item(item) => {
            assert_eq!(item.revision, 1);
            assert_eq!(item.updated_by, node_a);
            assert_eq!(item.body, json!({"markdown": secret_body_marker}));
        }
        other => panic!("expected Item, got {other:?}"),
    }

    // 3. 携带匹配 if_none_match_rev 返回 NotModified，且原始 HTTP 响应为 304 + 0 字节响应体。
    let not_modified = client
        .get_item(&cred_b, SyncKind::Task, "task:alpha", Some(1))
        .await
        .expect("get 304");
    assert_eq!(not_modified, GetItemOutcome::NotModified);

    let raw_http = reqwest::Client::new();
    let raw_304 = raw_http
        .get(format!(
            "http://{}/hub/sync/items/task/task%3Aalpha?if_none_match_rev=1",
            hub.api_addr()
        ))
        .bearer_auth(&cred_b)
        .send()
        .await
        .expect("raw 304");
    assert_eq!(raw_304.status(), reqwest::StatusCode::NOT_MODIFIED);
    assert!(raw_304.bytes().await.expect("304 bytes").is_empty());

    // 4. sync_changes 增量拉取：验证原始 JSON 中绝不含 body 字段，且支持 kind/limit 过滤。
    let raw_changes = raw_http
        .get(format!("http://{}/hub/sync/changes?since_seq=0", hub.api_addr()))
        .bearer_auth(&cred_b)
        .send()
        .await
        .expect("raw changes")
        .text()
        .await
        .expect("changes text");
    assert!(!raw_changes.contains(secret_body_marker));
    assert!(!raw_changes.contains("NOTE_BODY_ONLY_ON_DEMAND"));
    let parsed_raw: Value = serde_json::from_str(&raw_changes).expect("parse changes json");
    for item in parsed_raw["items"].as_array().expect("items array") {
        assert!(item.get("body").is_none(), "sync_changes 绝不能包含 body 字段");
    }

    let paged = client
        .sync_changes(&cred_b, 0, None, Some(1))
        .await
        .expect("paged sync");
    assert_eq!(paged.latest_seq, 2);
    assert!(paged.has_more);
    assert_eq!(paged.items.len(), 1);
    assert_eq!(paged.items[0].id, "task:alpha");

    let filtered = client
        .sync_changes(&cred_b, 0, Some(SyncKind::Todo), None)
        .await
        .expect("filtered sync");
    assert_eq!(filtered.items.len(), 1);
    assert_eq!(filtered.items[0].id, "note-1");

    // 5. 并发编辑：A、B 基于同一 revision=1 编辑，A 成功升至 2，B 提交返回 Conflict，绝不覆盖 A。
    let updated_by_a = match client
        .put_item(
            &cred_a,
            SyncKind::Task,
            "task:alpha",
            1,
            json!({"title": "A 胜出", "status": "done"}),
            json!({"markdown": "A 的最终正文"}),
        )
        .await
        .expect("put by a")
    {
        WriteItemOutcome::Applied(h) => h,
        other => panic!("expected Applied, got {other:?}"),
    };
    assert_eq!(updated_by_a.revision, 2);
    assert_eq!(updated_by_a.seq, 3);

    let conflict_b = client
        .put_item(
            &cred_b,
            SyncKind::Task,
            "task:alpha",
            1,
            json!({"title": "B 过期提交"}),
            json!({"markdown": "不应覆盖"}),
        )
        .await
        .expect("put conflict by b");
    assert_eq!(
        conflict_b,
        WriteItemOutcome::Conflict(SyncConflict {
            current_rev: 2,
            current_meta: json!({"title": "A 胜出", "status": "done"}),
            deleted: false,
        })
    );

    // 确认 Hub 上仍保留 A 的正文。
    match client
        .get_item(&cred_b, SyncKind::Task, "task:alpha", Some(1))
        .await
        .expect("get after update")
    {
        GetItemOutcome::Item(item) => {
            assert_eq!(item.revision, 2);
            assert_eq!(item.body, json!({"markdown": "A 的最终正文"}));
        }
        other => panic!("expected updated Item, got {other:?}"),
    }

    // 6. 软删除墓碑：错误 base_rev 冲突，正确 base_rev 软删除并进入增量流。
    let del_conflict = client
        .delete_item(&cred_b, SyncKind::Task, "task:alpha", 1)
        .await
        .expect("delete conflict");
    assert!(matches!(del_conflict, WriteItemOutcome::Conflict(_)));

    let deleted = match client
        .delete_item(&cred_b, SyncKind::Task, "task:alpha", 2)
        .await
        .expect("delete applied")
    {
        WriteItemOutcome::Applied(h) => h,
        other => panic!("expected Applied delete, got {other:?}"),
    };
    assert_eq!(deleted.revision, 3);
    assert_eq!(deleted.seq, 4);
    assert!(deleted.deleted);
    assert_eq!(deleted.updated_by, node_b);

    // since_seq=2 的增量拉取能看到软删除墓碑；since_seq=0 快照不包含已删除项。
    let delta = client
        .sync_changes(&cred_a, 2, None, None)
        .await
        .expect("delta after delete");
    assert_eq!(delta.latest_seq, 4);
    assert_eq!(delta.items.len(), 1);
    assert_eq!(delta.items[0].id, "task:alpha");
    assert!(delta.items[0].deleted);

    let snapshot = client
        .sync_changes(&cred_a, 0, None, None)
        .await
        .expect("snapshot after delete");
    assert_eq!(snapshot.latest_seq, 4);
    assert_eq!(snapshot.items.len(), 1);
    assert_eq!(snapshot.items[0].id, "note-1");

    hub.shutdown().await.expect("shutdown hub");
}

#[tokio::test]
async fn sync_realtime_sse_broadcasts_lightweight_headers_without_body() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (hub, client, token) = start_test_hub(dir.path()).await;
    let (node_a, cred_a) = join_device(&client, &token, "writer").await;
    let (_node_b, cred_b) = join_device(&client, &token, "subscriber").await;
    hub.store().set_controller(&node_a, true).expect("grant");

    let mut stream = client
        .subscribe_sync_events(&cred_b)
        .await
        .expect("subscribe sse");

    // 同时开一条原始 HTTP 流验证 SSE 帧内容不包含 body 字段或正文。
    let mut raw_sse = reqwest::Client::new()
        .get(format!("http://{}/hub/sync/events", hub.api_addr()))
        .bearer_auth(&cred_b)
        .send()
        .await
        .expect("raw sse");
    assert_eq!(raw_sse.status(), reqwest::StatusCode::OK);

    let body_secret = "ENCRYPTED_PROVIDER_PAYLOAD_MUST_NOT_BE_PUSHED";
    let put_res = client
        .put_item(
            &cred_a,
            SyncKind::Provider,
            "openai-main",
            0,
            json!({"name": "OpenAI", "enabled": true}),
            json!({"ciphertext": body_secret}),
        )
        .await
        .expect("put provider");
    assert!(matches!(put_res, WriteItemOutcome::Applied(_)));

    let first_event = tokio::time::timeout(Duration::from_secs(3), stream.next())
        .await
        .expect("sse timeout")
        .expect("sse read")
        .expect("sse item");
    match first_event {
        SyncStreamEvent::Change(header) => {
            assert_eq!(header.kind, SyncKind::Provider);
            assert_eq!(header.id, "openai-main");
            assert_eq!(header.revision, 1);
            assert_eq!(header.seq, 1);
            assert_eq!(header.updated_by, node_a);
            assert!(!header.deleted);
            assert_eq!(header.meta, json!({"name": "OpenAI", "enabled": true}));
        }
        other => panic!("expected Change event, got {other:?}"),
    }

    // 检查原始 SSE 帧中绝不包含正文载荷或 "body" 键。
    let mut raw_collected = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while !raw_collected.contains("openai-main") && tokio::time::Instant::now() < deadline {
        if let Ok(Ok(Some(chunk))) =
            tokio::time::timeout(Duration::from_millis(500), raw_sse.chunk()).await
        {
            raw_collected.push_str(&String::from_utf8_lossy(&chunk));
        }
    }
    assert!(raw_collected.contains("openai-main"));
    assert!(!raw_collected.contains(body_secret));
    assert!(!raw_collected.contains("\"body\""));

    // 软删除同样触发实时轻量推送。
    let del_res = client
        .delete_item(&cred_a, SyncKind::Provider, "openai-main", 1)
        .await
        .expect("delete provider");
    assert!(matches!(del_res, WriteItemOutcome::Applied(_)));

    let second_event = tokio::time::timeout(Duration::from_secs(3), stream.next())
        .await
        .expect("sse delete timeout")
        .expect("sse delete read")
        .expect("sse delete item");
    match second_event {
        SyncStreamEvent::Change(header) => {
            assert_eq!(header.id, "openai-main");
            assert_eq!(header.revision, 2);
            assert_eq!(header.seq, 2);
            assert!(header.deleted);
        }
        other => panic!("expected delete Change event, got {other:?}"),
    }

    drop(stream);
    drop(raw_sse);
    hub.shutdown().await.expect("shutdown hub");
}

#[tokio::test]
async fn sync_rejects_unauthenticated_and_revoked_devices() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (hub, client, token) = start_test_hub(dir.path()).await;
    let (node_a, cred_a) = join_device(&client, &token, "device-a").await;
    let raw_http = reqwest::Client::new();
    let base = format!("http://{}", hub.api_addr());

    // 1. 缺失 Authorization 头：全部端点必须返回 401。
    for resp in [
        raw_http
            .get(format!("{base}/hub/sync/changes"))
            .send()
            .await
            .expect("changes"),
        raw_http
            .get(format!("{base}/hub/sync/events"))
            .send()
            .await
            .expect("events"),
        raw_http
            .post(format!("{base}/hub/sync/import"))
            .send()
            .await
            .expect("import"),
        raw_http
            .post(format!("{base}/hub/sync/read"))
            .send()
            .await
            .expect("read"),
        raw_http
            .get(format!("{base}/hub/sync/items/task/t1"))
            .send()
            .await
            .expect("get"),
        raw_http
            .put(format!("{base}/hub/sync/items/task/t1"))
            .json(&json!({"base_rev": 0, "meta": {}, "body": {}}))
            .send()
            .await
            .expect("put"),
        raw_http
            .delete(format!("{base}/hub/sync/items/task/t1?base_rev=0"))
            .send()
            .await
            .expect("delete"),
    ] {
        assert_eq!(resp.status(), reqwest::StatusCode::UNAUTHORIZED);
    }

    // 2. 伪造凭据：全部拒绝。
    let fake = "bhc_forged_untrusted_credential";
    assert!(client.sync_changes(fake, 0, None, None).await.is_err());
    assert!(client.get_item(fake, SyncKind::Task, "t1", None).await.is_err());
    assert!(client
        .put_item(fake, SyncKind::Task, "t1", 0, json!({}), json!({}))
        .await
        .is_err());
    assert!(client.delete_item(fake, SyncKind::Task, "t1", 0).await.is_err());
    assert!(client.subscribe_sync_events(fake).await.is_err());

    // 3. 合法设备写入成功，被吊销后立即拒绝访问。
    let project = format!("{node_a}:proj-1");
    let project = project.as_str();
    assert!(matches!(
        client
            .put_item(
                &cred_a,
                SyncKind::DeviceProject,
                project,
                0,
                json!({"name": "berth", "nodeId": node_a}),
                json!({"path": "/work/berth"}),
            )
            .await
            .expect("put before revoke"),
        WriteItemOutcome::Applied(_)
    ));

    let parsed_id = node_a.parse().expect("parse node id");
    assert!(hub.revoke_device(parsed_id).expect("revoke"));

    assert!(client.sync_changes(&cred_a, 0, None, None).await.is_err());
    assert!(client
        .get_item(&cred_a, SyncKind::DeviceProject, project, None)
        .await
        .is_err());
    assert!(client
        .put_item(&cred_a, SyncKind::DeviceProject, project, 1, json!({}), json!({}))
        .await
        .is_err());
    assert!(client
        .delete_item(&cred_a, SyncKind::DeviceProject, project, 1)
        .await
        .is_err());
    assert!(client.subscribe_sync_events(&cred_a).await.is_err());
    for operation in ["import", "read"] {
        let response = raw_http
            .post(format!("{base}/hub/sync/{operation}"))
            .bearer_auth(&cred_a)
            .send()
            .await
            .expect("已撤权");
        assert_eq!(response.status(), reqwest::StatusCode::UNAUTHORIZED);
    }

    hub.shutdown().await.expect("shutdown hub");
}

#[tokio::test]
async fn sync_engine_text_cache_sse_invalidation_offline_readonly_and_reconnect_catchup() {
    use berth_mesh::{
        join_hub, HubSyncCacheConfig, HubSyncClientError, HubSyncEngine, HubSyncEngineEvent,
        HubSyncWriteResult,
    };

    let hub_dir = tempfile::tempdir().expect("hub dir");
    let dev_a_dir = tempfile::tempdir().expect("dev a dir");
    let dev_b_dir = tempfile::tempdir().expect("dev b dir");

    let (hub, _raw_client, token) = start_test_hub(hub_dir.path()).await;
    let hub_addr = hub.api_addr();
    let hub_url = format!("http://{hub_addr}");

    join_hub(dev_a_dir.path(), &hub_url, &token, "device-a", "0.42.0")
        .await
        .expect("join a");
    join_hub(dev_b_dir.path(), &hub_url, &token, "device-b", "0.42.0")
        .await
        .expect("join b");

    let engine_a = HubSyncEngine::open(dev_a_dir.path(), HubSyncCacheConfig::default())
        .expect("open engine a");
    let engine_b = HubSyncEngine::open(dev_b_dir.path(), HubSyncCacheConfig::default())
        .expect("open engine b");

    engine_a.sync_once().await.expect("sync a");
    let mut b_events = engine_b.subscribe();
    let loop_b = engine_b.spawn_background_loop();

    // 等待 B 首次追平上线。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !engine_b.status().online && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(engine_b.status().online);

    // 1. A 写入新条目；B 经 SSE 实时收到目录更新。
    let created = match engine_a
        .put_item(
            SyncKind::Todo,
            "doc-1",
            0,
            json!({"title": "第一版"}),
            json!({"markdown": "初始正文"}),
        )
        .await
        .expect("a put doc-1")
    {
        HubSyncWriteResult::Applied { header } => header,
        other => panic!("expected Applied, got {other:?}"),
    };
    assert_eq!(created.revision, 1);

    let got_sse = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match b_events.recv().await {
                Ok(HubSyncEngineEvent::Change(h)) if h.id == "doc-1" => return h,
                Ok(_) => continue,
                Err(_) => panic!("event channel closed"),
            }
        }
    })
    .await
    .expect("b sse change");
    assert_eq!(got_sse.revision, 1);
    assert_eq!(engine_b.list_catalog(Some(SyncKind::Todo)).len(), 1);

    // 2. 首次按需读取可与后台预取竞争；再次读取只走本地，不发送 304 探测。
    let first_read = engine_b
        .get_item(SyncKind::Todo, "doc-1")
        .await
        .expect("b first read");

    assert!(!first_read.not_modified);
    assert_eq!(first_read.item.as_ref().unwrap().body, json!({"markdown": "初始正文"}));
    assert_eq!(engine_b.status().cached_body_count, 1);

    let second_read = engine_b
        .get_item(SyncKind::Todo, "doc-1")
        .await
        .expect("b second read");
    assert!(second_read.from_cache);
    assert!(!second_read.not_modified);
    assert_eq!(second_read.item.as_ref().unwrap().body, json!({"markdown": "初始正文"}));

    // 3. A 更新到 revision=2；B 收到 SSE 后自动使旧正文缓存失效。
    let updated = engine_a
        .put_item(
            SyncKind::Todo,
            "doc-1",
            1,
            json!({"title": "第二版"}),
            json!({"markdown": "更新后正文"}),
        )
        .await
        .expect("a update doc-1");
    assert!(matches!(updated, HubSyncWriteResult::Applied { .. }));

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match b_events.recv().await {
                Ok(HubSyncEngineEvent::Change(h)) if h.id == "doc-1" && h.revision == 2 => break,
                Ok(_) => continue,
                Err(_) => panic!("event channel closed"),
            }
        }
    })
    .await
    .expect("b sse rev 2");
    assert!(engine_b
        .cached_items(SyncKind::Todo)
        .iter()
        .all(|i| i.revision == 2));

    // 乐观锁冲突透传验证。
    let conflict = engine_b
        .put_item(
            SyncKind::Todo,
            "doc-1",
            1,
            json!({"title": "过期编辑"}),
            json!({"markdown": "不应覆盖"}),
        )
        .await
        .expect("b conflict");
    assert!(matches!(
        conflict,
        HubSyncWriteResult::Conflict { conflict } if conflict.current_rev == 2
    ));

    // 重新拉取 revision=2 进入缓存。
    let fresh = engine_b
        .get_item(SyncKind::Todo, "doc-1")
        .await
        .expect("b fresh read");

    assert_eq!(fresh.item.as_ref().unwrap().body, json!({"markdown": "更新后正文"}));

    // 4. 停止 Hub 模拟断网：B 仍可离线读目录与已缓存正文，写操作被拒绝。
    hub.shutdown().await.expect("stop hub for offline test");
    let offline_read = engine_b
        .get_item(SyncKind::Todo, "doc-1")
        .await
        .expect("offline cache read");
    assert!(offline_read.from_cache);
    assert!(!offline_read.not_modified);
    assert_eq!(offline_read.item.as_ref().unwrap().body, json!({"markdown": "更新后正文"}));
    // 本地读取不探测连接，断线由 SSE 感知。
    tokio::time::timeout(Duration::from_secs(3), async {
        while !engine_b.status().readonly {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("断线后切换只读");

    let offline_write = engine_b
        .put_item(SyncKind::Todo, "doc-2", 0, json!({}), json!({}))
        .await
        .unwrap_err();
    assert!(matches!(offline_write, HubSyncClientError::OfflineReadOnly));

    let offline_miss = engine_b
        .get_item(SyncKind::Todo, "uncached-doc")
        .await
        .unwrap_err();
    assert!(matches!(offline_miss, HubSyncClientError::OfflineCacheMiss));

    loop_b.shutdown().await;

    // 5. 同地址重启 Hub 模拟重连：先在离线期间由同步存储写入新条目，重启后 B 按 last_seq 追平。
    let restarted_hub = HubServer::start(HubConfig::new(
        hub_addr,
        loopback_ephemeral(),
        hub_dir.path().to_path_buf(),
    ))
    .await
    .expect("restart hub");
    restarted_hub
        .sync_store()
        .put_item(
            SyncKind::Task,
            "task-offline",
            0,
            json!({"title": "断网期间新增任务"}),
            json!({"detail": "offline task body"}),
            "node-a",
        )
        .expect("put while b offline");

    let status_after_reconnect = engine_b.sync_once().await.expect("b reconnect catchup");
    assert!(status_after_reconnect.online);
    assert!(!status_after_reconnect.readonly);
    assert_eq!(status_after_reconnect.last_seq, 3);
    assert_eq!(engine_b.list_catalog(Some(SyncKind::Task)).len(), 1);
    assert_eq!(engine_b.list_catalog(Some(SyncKind::Task))[0].id, "task-offline");

    restarted_hub.shutdown().await.expect("shutdown restarted hub");
}

#[tokio::test]
async fn r01_switch_hub_and_leave_isolates_old_sse_catalog_cache_and_cursor() {
    use berth_mesh::{
        join_hub, HubSyncCacheConfig, HubSyncEngine, MeshMembership, HUB_SYNC_CATALOG_FILE,
    };

    let hub_a_dir = tempfile::tempdir().expect("hub a dir");
    let hub_b_dir = tempfile::tempdir().expect("hub b dir");
    let dev_dir = tempfile::tempdir().expect("dev dir");

    let (hub_a, _client_a, token_a) = start_test_hub(hub_a_dir.path()).await;
    let (hub_b, _client_b, token_b) = start_test_hub(hub_b_dir.path()).await;
    let url_a = format!("http://{}", hub_a.api_addr());
    let url_b = format!("http://{}", hub_b.api_addr());

    // Hub A 与 Hub B 上存在同名同 ID 条目，但内容截然不同。
    hub_a
        .sync_store()
        .put_item(
            SyncKind::Task,
            "same-id",
            0,
            json!({"title": "FROM_HUB_A"}),
            json!({"markdown": "BODY_FROM_HUB_A"}),
            "hub-a-writer",
        )
        .expect("put on hub a");
    hub_b
        .sync_store()
        .put_item(
            SyncKind::Task,
            "same-id",
            0,
            json!({"title": "FROM_HUB_B"}),
            json!({"markdown": "BODY_FROM_HUB_B"}),
            "hub-b-writer",
        )
        .expect("put on hub b");

    // 1. 设备先入网 Hub A，追平目录并缓存正文。
    join_hub(dev_dir.path(), &url_a, &token_a, "dev-switch", "0.42.0")
        .await
        .expect("join a");
    let engine = HubSyncEngine::open(dev_dir.path(), HubSyncCacheConfig::default())
        .expect("open engine");
    let loop_handle = engine.spawn_background_loop();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !(engine.status().online && engine.list_catalog(Some(SyncKind::Task)).len() == 1)
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert_eq!(
        engine.list_catalog(Some(SyncKind::Task))[0].meta["title"],
        json!("FROM_HUB_A")
    );
    let read_a = engine
        .get_item(SyncKind::Task, "same-id")
        .await
        .expect("read a");
    assert_eq!(
        read_a.item.as_ref().unwrap().body,
        json!({"markdown": "BODY_FROM_HUB_A"})
    );

    // 2. 切换至 Hub B：reload_membership 立即递增代次、清空旧缓存并取消旧 SSE 流。
    let gen_a = engine.generation();
    join_hub(dev_dir.path(), &url_b, &token_b, "dev-switch", "0.42.0")
        .await
        .expect("join b");
    engine.reload_membership().expect("reload b");
    assert_ne!(engine.generation(), gen_a);

    // 切域瞬间在 Hub A 上写入新变更，模拟旧域迟到 SSE。
    hub_a
        .sync_store()
        .put_item(
            SyncKind::Task,
            "same-id",
            1,
            json!({"title": "LATE_LEAK_FROM_HUB_A"}),
            json!({"markdown": "LATE_BODY_FROM_HUB_A"}),
            "hub-a-writer",
        )
        .expect("late put on hub a");

    // 等待后台循环连上 Hub B 追平。
    let deadline_b = tokio::time::Instant::now() + Duration::from_secs(3);
    while !(engine.status().online
        && engine
            .list_catalog(Some(SyncKind::Task))
            .first()
            .is_some_and(|h| h.meta["title"] == json!("FROM_HUB_B")))
        && tokio::time::Instant::now() < deadline_b
    {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    tokio::time::sleep(Duration::from_millis(120)).await;

    // 校验目录、正文与磁盘游标文件均只包含 Hub B，绝不含 Hub A 任何数据。
    let catalog_b = engine.list_catalog(Some(SyncKind::Task));
    assert_eq!(catalog_b.len(), 1);
    assert_eq!(catalog_b[0].meta["title"], json!("FROM_HUB_B"));

    let read_b = engine
        .get_item(SyncKind::Task, "same-id")
        .await
        .expect("read b");
    assert_eq!(
        read_b.item.as_ref().unwrap().body,
        json!({"markdown": "BODY_FROM_HUB_B"})
    );

    let disk_raw = std::fs::read_to_string(dev_dir.path().join(HUB_SYNC_CATALOG_FILE))
        .expect("read disk catalog");
    assert!(disk_raw.contains("FROM_HUB_B"));
    assert!(!disk_raw.contains("FROM_HUB_A"));
    assert!(!disk_raw.contains("LATE_LEAK_FROM_HUB_A"));

    // 3. 退网后目录、缓存、磁盘游标全部清零，Hub B 后续变更也不再污染。
    MeshMembership::remove(dev_dir.path()).expect("leave");
    let left = engine.reload_membership().expect("reload leave");
    assert!(!left.configured);
    assert_eq!(left.last_seq, 0);
    assert!(engine.list_catalog(None).is_empty());
    assert_eq!(engine.status().cached_body_count, 0);

    hub_b
        .sync_store()
        .put_item(
            SyncKind::Task,
            "after-leave",
            0,
            json!({"title": "AFTER_LEAVE"}),
            json!({"markdown": "NOPE"}),
            "hub-b-writer",
        )
        .expect("put after leave");
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(engine.list_catalog(None).is_empty());

    loop_handle.shutdown().await;
    hub_a.shutdown().await.expect("shutdown hub a");
    hub_b.shutdown().await.expect("shutdown hub b");
}

#[tokio::test]
async fn r04_revoke_device_kicks_sse_clears_cache_while_real_outage_keeps_offline_cache() {
    use berth_mesh::{join_hub, HubSyncCacheConfig, HubSyncClientError, HubSyncEngine};

    let hub_dir = tempfile::tempdir().expect("hub dir");
    let revoked_dir = tempfile::tempdir().expect("revoked dev dir");
    let outage_dir = tempfile::tempdir().expect("outage dev dir");

    let (hub, client, token) = start_test_hub(hub_dir.path()).await;
    let hub_url = format!("http://{}", hub.api_addr());

    hub.sync_store()
        .put_item(
            SyncKind::Todo,
            "secret-doc",
            0,
            json!({"title": "机密文档"}),
            json!({"markdown": "RESTRICTED_CONTENT"}),
            "admin",
        )
        .expect("put doc");

    let (revoked_id, revoked_membership) =
        join_hub(revoked_dir.path(), &hub_url, &token, "to-be-revoked", "0.42.0")
            .await
            .expect("join revoked");
    join_hub(outage_dir.path(), &hub_url, &token, "normal-dev", "0.42.0")
        .await
        .expect("join normal");

    let revoked_engine = HubSyncEngine::open(revoked_dir.path(), HubSyncCacheConfig::default())
        .expect("open revoked engine");
    let outage_engine = HubSyncEngine::open(outage_dir.path(), HubSyncCacheConfig::default())
        .expect("open outage engine");

    let revoked_loop = revoked_engine.spawn_background_loop();
    outage_engine.sync_once().await.expect("sync outage engine");

    // 等待被测设备上线并缓存正文。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !revoked_engine.status().online && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(revoked_engine
        .get_item(SyncKind::Todo, "secret-doc")
        .await
        .expect("cache before revoke")
        .item
        .is_some());
    assert!(outage_engine
        .get_item(SyncKind::Todo, "secret-doc")
        .await
        .expect("cache on normal dev")
        .item
        .is_some());
    assert_eq!(revoked_engine.status().cached_body_count, 1);

    // 直接再开一条 SSE 流，验证 revoke_device 瞬间将其踢断。
    let mut direct_sse = client
        .subscribe_sync_events(&revoked_membership.device_credential)
        .await
        .expect("direct sse");

    // 1. 吊销设备：旧 SSE 立即断开，引擎置 unauthorized=true 且清空目录与受限缓存。
    assert!(hub.revoke_device(revoked_id.node_id()).expect("revoke"));

    let kicked = tokio::time::timeout(Duration::from_secs(2), direct_sse.next())
        .await
        .expect("sse should close promptly on revoke")
        .expect("sse stream clean close");
    assert!(kicked.is_none(), "被吊销设备的 SSE 连接必须立即关闭");

    let deadline_unauth = tokio::time::Instant::now() + Duration::from_secs(3);
    while !revoked_engine.status().unauthorized && tokio::time::Instant::now() < deadline_unauth {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    let st = revoked_engine.status();
    assert!(st.unauthorized);
    assert!(!st.online);
    assert!(st.readonly);
    assert_eq!(st.catalog_count, 0);
    assert_eq!(st.cached_body_count, 0);

    // 吊销后 get_item / put_item 均返回 Unauthorized，绝不回显旧缓存！
    let err_read = revoked_engine
        .get_item(SyncKind::Todo, "secret-doc")
        .await
        .unwrap_err();
    assert!(matches!(err_read, HubSyncClientError::Unauthorized(_)));
    let err_write = revoked_engine
        .put_item(SyncKind::Todo, "new-doc", 0, json!({}), json!({}))
        .await
        .unwrap_err();
    assert!(matches!(err_write, HubSyncClientError::Unauthorized(_)));

    revoked_loop.shutdown().await;

    // 2. 对照验证：真实停 Hub（网络中断）时，未撤权设备仍可离线读取已缓存正文。
    hub.shutdown().await.expect("stop hub");
    let offline_read = outage_engine
        .get_item(SyncKind::Todo, "secret-doc")
        .await
        .expect("offline cache still readable");
    assert!(offline_read.from_cache);
    assert_eq!(
        offline_read.item.as_ref().unwrap().body,
        json!({"markdown": "RESTRICTED_CONTENT"})
    );
    assert!(!outage_engine.status().unauthorized);
    // 此引擎没有后台循环，缓存命中时网络状态不变。
    assert!(outage_engine.status().online);
    assert!(outage_engine.sync_once().await.is_err());
    assert!(outage_engine.status().readonly);
}

#[tokio::test]
async fn r05_subscribe_before_catchup_converges_without_manual_refresh_on_initial_and_reconnect() {
    use berth_mesh::{join_hub, HubSyncCacheConfig, HubSyncEngine};

    let hub_dir = tempfile::tempdir().expect("hub dir");
    let dev_dir = tempfile::tempdir().expect("dev dir");

    let (hub, _client, token) = start_test_hub(hub_dir.path()).await;
    let hub_addr = hub.api_addr();
    let hub_url = format!("http://{hub_addr}");

    // 首次连接前写入初始数据。
    hub.sync_store()
        .put_item(
            SyncKind::Task,
            "t-initial",
            0,
            json!({"title": "初始任务"}),
            json!({"markdown": "init"}),
            "writer",
        )
        .expect("put initial");

    join_hub(dev_dir.path(), &hub_url, &token, "dev-r05", "0.42.0")
        .await
        .expect("join r05");

    let engine = HubSyncEngine::open(dev_dir.path(), HubSyncCacheConfig::default()).expect("open");
    let loop_handle = engine.spawn_background_loop();

    // 在首次启动窗口内立即写入一条后保持完全静默，验证无需手动刷新自动收敛。
    hub.sync_store()
        .put_item(
            SyncKind::Task,
            "t-window-1",
            0,
            json!({"title": "首次空窗写入"}),
            json!({"markdown": "w1"}),
            "writer",
        )
        .expect("put window 1");

    let deadline1 = tokio::time::Instant::now() + Duration::from_secs(4);
    while engine.list_catalog(Some(SyncKind::Task)).len() < 2
        && tokio::time::Instant::now() < deadline1
    {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert_eq!(engine.list_catalog(Some(SyncKind::Task)).len(), 2);

    // 模拟断线重连：停 Hub → 同地址重启 Hub 并写入一条静默数据 → 自动重连收敛。
    hub.shutdown().await.expect("stop hub");
    tokio::time::sleep(Duration::from_millis(120)).await;

    let restarted = HubServer::start(HubConfig::new(
        hub_addr,
        loopback_ephemeral(),
        hub_dir.path().to_path_buf(),
    ))
    .await
    .expect("restart hub");
    restarted
        .sync_store()
        .put_item(
            SyncKind::Task,
            "t-window-reconnect",
            0,
            json!({"title": "重连空窗写入"}),
            json!({"markdown": "w2"}),
            "writer",
        )
        .expect("put reconnect");

    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(6);
    while engine.list_catalog(Some(SyncKind::Task)).len() < 3
        && tokio::time::Instant::now() < deadline2
    {
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert_eq!(engine.list_catalog(Some(SyncKind::Task)).len(), 3);

    loop_handle.shutdown().await;
    restarted.shutdown().await.expect("shutdown restarted");
}

#[tokio::test]
async fn sync_kind_supports_memory_expert_custom_namespaces_and_rejects_invalid_kind_with_400() {
    use berth_mesh::protocol::{GetItemOutcome, WriteItemOutcome};

    let hub_dir = tempfile::tempdir().expect("hub dir");
    let dev_dir = tempfile::tempdir().expect("dev dir");

    let (hub, client, token) = start_test_hub(hub_dir.path()).await;
    let hub_url = format!("http://{}", hub.api_addr());
    let (identity, membership) =
        berth_mesh::join_hub(dev_dir.path(), &hub_url, &token, "dev-kind", "0.42.0")
            .await
            .expect("join hub");
    hub.store()
        .set_controller(&identity.node_id().to_string(), true)
        .expect("grant");
    let cred = &membership.device_credential;

    let custom_kind = SyncKind::Custom("prompt_template_v1".into());
    assert_eq!(custom_kind.as_str(), "prompt_template_v1");

    // 1. 预置新增的 memory / expert 与任意合法 snake_case 自定义类型均可直接写入、按需读取与增量拉取。
    for (kind, id, title) in [
        (SyncKind::Memory, "mem-01", "用户偏好记忆"),
        (SyncKind::Expert, "exp-01", "架构评审专家"),
        (custom_kind.clone(), "tpl-01", "代码审查模板"),
    ] {
        let put = client
            .put_item(
                cred,
                kind.clone(),
                id,
                0,
                json!({ "title": title }),
                json!({ "markdown": format!("# {title}\ncontent") }),
            )
            .await
            .expect("put sync item");
        let header = match put {
            WriteItemOutcome::Applied(item) => item,
            other => panic!("expected Applied, got {other:?}"),
        };
        assert_eq!(header.kind, kind);
        assert_eq!(header.revision, 1);

        let fetched = client
            .get_item(cred, kind.clone(), id, None)
            .await
            .expect("get sync item");
        match fetched {
            GetItemOutcome::Item(item) => {
                assert_eq!(item.kind, kind);
                assert_eq!(item.id, id);
                assert_eq!(item.meta["title"], json!(title));
            }
            other => panic!("expected Item, got {other:?}"),
        }

        let filtered = client
            .sync_changes(cred, 0, Some(kind.clone()), None)
            .await
            .expect("sync changes filtered");
        assert_eq!(filtered.items.len(), 1);
        assert_eq!(filtered.items[0].kind, kind);
        assert_eq!(filtered.items[0].id, id);
    }

    // 2. 全量 sync_changes 能同时返回这 3 条记录。
    let all_changes = client
        .sync_changes(cred, 0, None, None)
        .await
        .expect("sync all changes");
    assert_eq!(all_changes.items.len(), 3);

    // 3. 非法类型名（大写、数字开头、连字符、超过 48 字节）在 HTTP 入口一律拒绝 400 Bad Request。
    let http = reqwest::Client::new();
    let too_long = "a".repeat(49);
    for invalid_kind in ["BadCase", "1bad", "a-b", too_long.as_str()] {
        let url_get = format!("{hub_url}/hub/sync/items/{invalid_kind}/item-1");
        let resp_get = http
            .get(&url_get)
            .bearer_auth(cred)
            .send()
            .await
            .expect("send invalid get");
        assert_eq!(
            resp_get.status(),
            reqwest::StatusCode::BAD_REQUEST,
            "GET should reject invalid kind `{invalid_kind}` with 400"
        );

        let url_changes = format!("{hub_url}/hub/sync/changes?since_seq=0&kind={invalid_kind}");
        let resp_changes = http
            .get(&url_changes)
            .bearer_auth(cred)
            .send()
            .await
            .expect("send invalid changes");
        assert_eq!(
            resp_changes.status(),
            reqwest::StatusCode::BAD_REQUEST,
            "changes should reject invalid kind `{invalid_kind}` with 400"
        );
    }

    hub.shutdown().await.expect("shutdown hub");
}

/// R11：模拟真实 CLI 独立打开 `HubStore` 撤权（不走进程内 `HubServer::revoke_device` 广播），
/// 验证已建立的 SSE 连接在有新事件时立即断开且不泄漏数据，静默时也在定时复验内断开并清空客户端缓存。
#[tokio::test]
async fn r11_external_cli_store_revoke_drops_existing_sse_and_clears_cache() {
    use berth_mesh::{
        hub::HubStore, join_hub, HubSyncCacheConfig, HubSyncClientError, HubSyncEngine,
        PeerAllowlist,
    };

    let hub_dir = tempfile::tempdir().expect("hub dir");
    let dev_revoked_dir = tempfile::tempdir().expect("revoked dir");
    let dev_writer_dir = tempfile::tempdir().expect("writer dir");

    let (hub, client, token) = start_test_hub(hub_dir.path()).await;
    let hub_url = format!("http://{}", hub.api_addr());

    let (_revoked_id, revoked_membership) = join_hub(
        dev_revoked_dir.path(),
        &hub_url,
        &token,
        "cli-revoked-dev",
        "0.42.0",
    )
    .await
    .expect("join revoked");
    let (_writer_id, writer_membership) = join_hub(
        dev_writer_dir.path(),
        &hub_url,
        &token,
        "cli-writer-dev",
        "0.42.0",
    )
    .await
    .expect("join writer");

    let revoked_engine =
        HubSyncEngine::open(dev_revoked_dir.path(), HubSyncCacheConfig::default()).expect("open");
    let revoked_loop = revoked_engine.spawn_background_loop();

    // 写入初始文档并缓存正文。
    client
        .put_item(
            &writer_membership.device_credential,
            SyncKind::Todo,
            "before-revoke",
            0,
            json!({"title": "Before Revoke"}),
            json!({"markdown": "INITIAL_SECRET"}),
        )
        .await
        .expect("put initial");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while revoked_engine
        .list_catalog(Some(SyncKind::Todo))
        .is_empty()
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(revoked_engine
        .get_item(SyncKind::Todo, "before-revoke")
        .await
        .expect("cache initial")
        .item
        .is_some());

    // 建立独立 SSE 流验证独立 CLI 撤权路径。
    let mut sse_on_event = client
        .subscribe_sync_events(&revoked_membership.device_credential)
        .await
        .expect("sse on event");

    // 模拟真实 `berth hub revoke` CLI：独立打开同一 data_dir 的 HubStore 写磁盘撤权，不发进程内信号。
    let cli_store = HubStore::open(hub_dir.path(), PeerAllowlist::new()).expect("open cli store");
    assert!(cli_store
        .revoke_device(&revoked_membership.node_id)
        .expect("cli revoke device"));

    // 写入一条撤权后的新文档：旧 SSE 绝不能收到这条事件，且应立刻关闭。
    client
        .put_item(
            &writer_membership.device_credential,
            SyncKind::Todo,
            "after-revoke-secret",
            0,
            json!({"title": "After Revoke Secret"}),
            json!({"markdown": "MUST_NOT_LEAK"}),
        )
        .await
        .expect("put after revoke");

    let next_frame = tokio::time::timeout(Duration::from_secs(3), sse_on_event.next())
        .await
        .expect("sse should close promptly on post-revoke event")
        .expect("sse clean close");
    assert!(
        next_frame.is_none(),
        "独立 CLI 撤权后，旧 SSE 不应收到任何新事件而必须直接关闭"
    );

    // 后台引擎在重连/复验后必须进入 unauthorized 且清空旧目录与缓存。
    let deadline_unauth = tokio::time::Instant::now() + Duration::from_secs(8);
    while !revoked_engine.status().unauthorized && tokio::time::Instant::now() < deadline_unauth {
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let st = revoked_engine.status();
    assert!(st.unauthorized, "后台同步引擎应感知独立 CLI 撤权");
    assert!(!st.online);
    assert!(st.readonly);
    assert_eq!(st.catalog_count, 0);
    assert_eq!(st.cached_body_count, 0);

    // 后续读写均被 401 拒绝。
    let read_err = revoked_engine
        .get_item(SyncKind::Todo, "before-revoke")
        .await
        .unwrap_err();
    assert!(matches!(read_err, HubSyncClientError::Unauthorized(_)));
    let write_err = revoked_engine
        .put_item(SyncKind::Todo, "blocked", 0, json!({}), json!({}))
        .await
        .unwrap_err();
    assert!(matches!(write_err, HubSyncClientError::Unauthorized(_)));

    revoked_loop.shutdown().await;
    hub.shutdown().await.expect("shutdown hub");
}

#[tokio::test]
async fn import_batches_are_create_only_and_all_text_survives_offline_restart() {
    use berth_mesh::protocol::ImportSyncItem;
    use berth_mesh::{join_hub, HubSyncEngine, HubSyncWriteResult};

    let hub_dir = tempfile::tempdir().unwrap();
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let (hub, _, token) = start_test_hub(hub_dir.path()).await;
    let url = format!("http://{}", hub.api_addr());
    for (dir, name) in [(&a, "a"), (&b, "b")] {
        join_hub(dir.path(), &url, &token, name, "0.42.0")
            .await
            .unwrap();
    }
    let writer = HubSyncEngine::open(a.path(), Default::default()).unwrap();
    let reader = HubSyncEngine::open(b.path(), Default::default()).unwrap();
    writer.sync_once().await.unwrap();
    reader.sync_once().await.unwrap();
    let background = reader.spawn_background_loop();
    let items: Vec<_> = (0..202)
        .map(|n| ImportSyncItem {
            kind: SyncKind::Todo,
            id: format!("doc-{n}"),
            meta: json!({"title":"同名"}),
            body: json!({"markdown":format!("正文{n}")}),
        })
        .collect();
    // 一个非法 ID 触发整批回滚，成功那条也不得写入。
    let mut invalid = items[..2].to_vec();
    invalid[1].id.clear();
    assert!(writer.import_items(&invalid).await.is_err());
    assert_eq!(writer.sync_once().await.unwrap().last_seq, 0);
    let results = writer.import_items(&items).await.unwrap();
    assert_eq!(results.len(), 202);
    assert!(results
        .iter()
        .all(|r| matches!(r, HubSyncWriteResult::Applied { .. })));
    assert_eq!(writer.cached_items(SyncKind::Todo).len(), 202);
    tokio::time::timeout(Duration::from_secs(5), async {
        while reader.status().cached_body_count != 202 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("自动补齐全部正文");
    background.shutdown().await;
    writer
        .put_item(
            SyncKind::Todo,
            "doc-0",
            1,
            json!({}),
            json!({"markdown":"编辑后"}),
        )
        .await
        .unwrap();
    writer
        .delete_item(SyncKind::Todo, "doc-1", 1)
        .await
        .unwrap();
    let retried = writer.import_items(&items).await.unwrap();
    assert!(retried
        .iter()
        .all(|r| matches!(r, HubSyncWriteResult::Conflict { .. })));
    reader.sync_once().await.unwrap();
    reader.sync_texts().await.unwrap();
    drop(reader);
    hub.shutdown().await.unwrap();
    let reopened = HubSyncEngine::open(b.path(), Default::default()).unwrap();
    assert_eq!(reopened.cached_items(SyncKind::Todo).len(), 201);
    assert!(reopened
        .cached_items(SyncKind::Todo)
        .iter()
        .all(|i| i.id != "doc-1"));
    let todo = reopened.get_item(SyncKind::Todo, "doc-0").await.unwrap();
    assert!(todo.from_cache);
    assert_eq!(todo.item.unwrap().body["markdown"], "编辑后");
    assert!(reopened.import_items(&items).await.is_err());
}

/// 仅测同步引擎本地路径，不包含 GUI 渲染和传输桥耗时。按需手动运行，避免 CI 时间抖动。
#[tokio::test]
#[ignore]
async fn measure_local_text_cache_after_restart() {
    use berth_mesh::protocol::ImportSyncItem;
    use berth_mesh::{join_hub, HubSyncEngine};
    use std::time::Instant;

    let hub_dir = tempfile::tempdir().unwrap();
    let device = tempfile::tempdir().unwrap();
    let (hub, _, token) = start_test_hub(hub_dir.path()).await;
    let url = format!("http://{}", hub.api_addr());
    join_hub(device.path(), &url, &token, "a", "0.42.0")
        .await
        .unwrap();
    let writer = HubSyncEngine::open(device.path(), Default::default()).unwrap();
    writer.sync_once().await.unwrap();
    let items: Vec<_> = (0..3000)
        .map(|n| ImportSyncItem {
            kind: SyncKind::Todo,
            id: format!("doc-{n}"),
            meta: json!({"title":format!("知识 {n}")}),
            body: json!({"markdown":"测试".repeat(390)}),
        })
        .collect();
    let start = Instant::now();
    writer.import_items(&items).await.unwrap();
    let upload = start.elapsed();
    drop(writer);
    hub.shutdown().await.unwrap();
    let start = Instant::now();
    let reader = HubSyncEngine::open(device.path(), Default::default()).unwrap();
    let open = start.elapsed();
    let mut list = Vec::new();
    let mut read = Vec::new();
    let mut scan = Vec::new();
    for n in 0..30 {
        let start = Instant::now();
        let headers = reader.list_catalog(Some(SyncKind::Todo));
        list.push(start.elapsed());
        assert_eq!(headers.len(), 3000);
        let start = Instant::now();
        let item = reader
            .get_item(SyncKind::Todo, &headers[n * 100].id)
            .await
            .unwrap();
        read.push(start.elapsed());
        assert!(item.from_cache);
        let start = Instant::now();
        let count = reader
            .cached_items(SyncKind::Todo)
            .into_iter()
            .filter(|i| i.body["markdown"].as_str().unwrap().contains("缺失关键词"))
            .count();
        scan.push(start.elapsed());
        assert_eq!(count, 0);
    }
    list.sort();
    read.sort();
    scan.sort();
    println!(
        "3k / 7 MB: upload {upload:?}, cold open {open:?}, P95 list {:?}, read {:?}, scan {:?}",
        list[28], read[28], scan[28]
    );
}

/// ADR-003：未入网写本机库 → 入网并入 Hub 并存档本机库 → 退网写回本机库继续读写。
#[tokio::test]
async fn local_library_merges_into_hub_on_join_and_returns_on_leave() {
    use berth_mesh::sync_store::{HUB_DATA_SUBDIR, HUB_STATE_FILE};
    use berth_mesh::{join_hub, HubSyncCacheConfig, HubSyncEngine, HubSyncWriteResult, MeshMembership};

    let hub_dir = tempfile::tempdir().expect("hub dir");
    let dev_dir = tempfile::tempdir().expect("dev dir");
    let (hub, _client, token) = start_test_hub(hub_dir.path()).await;
    let hub_url = format!("http://{}", hub.api_addr());

    // 1. 未入网：写进本机库。
    let engine = HubSyncEngine::open(dev_dir.path(), HubSyncCacheConfig::default()).expect("open");
    assert!(engine.status().local);
    let put = engine
        .put_item(
            SyncKind::Todo,
            "note_local",
            0,
            json!({"title": "本机笔记"}),
            json!({"markdown": "入网前写的"}),
        )
        .await
        .expect("local put");
    assert!(matches!(put, HubSyncWriteResult::Applied { .. }));

    // 2. 入网：追平后并入 Hub，本机库改名存档。
    join_hub(dev_dir.path(), &hub_url, &token, "dev", "0.42.0")
        .await
        .expect("join");
    engine.reload_membership().expect("reload");
    assert!(!engine.status().local);
    engine.sync_once().await.expect("sync");
    assert!(matches!(
        hub.sync_store().get_item(SyncKind::Todo, "note_local", None),
        Ok(GetItemOutcome::Item(item)) if item.body["markdown"] == "入网前写的"
    ));
    assert!(!dev_dir.path().join(HUB_DATA_SUBDIR).exists());
    let archived = std::fs::read_dir(dev_dir.path())
        .expect("read dev dir")
        .filter_map(Result::ok)
        .any(|e| e.file_name().to_string_lossy().starts_with("hub.merged-"));
    assert!(archived);
    // 重复追平不重复导入。
    engine.sync_once().await.expect("sync again");
    assert_eq!(engine.list_catalog(Some(SyncKind::Todo)).len(), 1);

    // 3. 退网：写回本机库，退网后照常读写。
    let written = engine.write_back_before_leave(false).await.expect("write back");
    assert_eq!(written, 1);
    MeshMembership::remove(dev_dir.path()).expect("leave");
    let status = engine.reload_membership().expect("reload after leave");
    assert!(status.local && !status.readonly);
    let read = engine
        .get_item(SyncKind::Todo, "note_local")
        .await
        .expect("read local");
    assert_eq!(read.item.expect("item").body["markdown"], "入网前写的");

    // 4. 本机库目录就是本机 Hub 的数据目录时不并入、不存档。
    std::fs::write(dev_dir.path().join(HUB_DATA_SUBDIR).join(HUB_STATE_FILE), "{}")
        .expect("mark as hub dir");
    join_hub(dev_dir.path(), &hub_url, &token, "dev", "0.42.0")
        .await
        .expect("rejoin");
    engine.reload_membership().expect("reload");
    engine.sync_once().await.expect("sync");
    assert!(dev_dir.path().join(HUB_DATA_SUBDIR).exists());
}

/// 插件会在每台设备上执行：只有管理端能写，批量导入与直接写上一版都不是旁路；
/// 覆盖、删除时守望节点自己留下上一版。
#[tokio::test]
async fn only_controllers_write_plugins_and_the_hub_keeps_the_previous_version() {
    use berth_mesh::MeshError;

    let dir = tempfile::tempdir().expect("tempdir");
    let (hub, client, token) = start_test_hub(dir.path()).await;
    let (node, cred) = join_device(&client, &token, "member").await;
    assert!(client.status().await.expect("status").plugin_store);

    let put = |kind: SyncKind, base_rev: u64, enabled: bool, archive: &str| {
        let (client, cred, archive) = (client.clone(), cred.clone(), archive.to_owned());
        async move {
            client
                .put_item(&cred, kind, "demo", base_rev, json!({"enabled": enabled}), json!({"archive": archive}))
                .await
        }
    };
    let previous = || match hub.sync_store().get_item(SyncKind::PluginPrevious, "demo", None) {
        Ok(GetItemOutcome::Item(item)) => Some(item.body["archive"].as_str().unwrap().to_owned()),
        _ => None,
    };

    // 普通成员：写、删、批量导入都被拒，且不是「凭据失效」。
    assert!(matches!(put(SyncKind::Plugin, 0, true, "v1").await, Err(MeshError::Rejected(_))));
    assert!(matches!(
        client.delete_item(&cred, SyncKind::Plugin, "demo", 1).await,
        Err(MeshError::Rejected(_))
    ));
    hub.store().set_controller(&node, true).expect("grant");
    for kind in [SyncKind::Plugin, SyncKind::PluginPrevious] {
        let status = reqwest::Client::new()
            .post(format!("http://{}/hub/sync/import", hub.api_addr()))
            .bearer_auth(&cred)
            .json(&json!([{"kind": kind, "id": "demo", "meta": {}, "body": {}}]))
            .send()
            .await
            .expect("import")
            .status();
        assert_eq!(status, reqwest::StatusCode::FORBIDDEN);
    }
    assert!(matches!(put(SyncKind::PluginPrevious, 0, true, "x").await, Err(MeshError::Rejected(_))));

    // 管理端：覆盖时转存上一版；只改启用状态不转存。
    assert!(matches!(put(SyncKind::Plugin, 0, true, "v1").await, Ok(WriteItemOutcome::Applied(_))));
    assert_eq!(previous(), None);
    assert!(matches!(put(SyncKind::Plugin, 1, true, "v2").await, Ok(WriteItemOutcome::Applied(_))));
    assert_eq!(previous().as_deref(), Some("v1"));
    assert!(matches!(put(SyncKind::Plugin, 2, false, "v2").await, Ok(WriteItemOutcome::Applied(_))));
    assert_eq!(previous().as_deref(), Some("v1"));
    // 版本冲突的写入不动上一版。
    assert!(matches!(put(SyncKind::Plugin, 1, true, "v3").await, Ok(WriteItemOutcome::Conflict(_))));
    assert_eq!(previous().as_deref(), Some("v1"));
    // 删除也留一版；从墓碑重建不会用空内容把它挤掉。
    client.delete_item(&cred, SyncKind::Plugin, "demo", 3).await.expect("delete");
    assert_eq!(previous().as_deref(), Some("v2"));
    assert!(matches!(put(SyncKind::Plugin, 4, true, "v3").await, Ok(WriteItemOutcome::Applied(_))));
    assert_eq!(previous().as_deref(), Some("v2"));

    // 成员都能读。
    let (_, reader) = join_device(&client, &token, "reader").await;
    assert!(matches!(
        client.get_item(&reader, SyncKind::Plugin, "demo", None).await,
        Ok(GetItemOutcome::Item(item)) if item.body["archive"] == "v3"
    ));
    hub.shutdown().await.expect("shutdown");
}

/// 权限表：普通设备只能改共享内容和自己的上报，共享配置只读；授权为管理端后已连上的设备马上知道。
#[tokio::test]
async fn members_share_content_and_report_themselves_but_only_controllers_configure() {
    use berth_mesh::MeshError;

    let hub_dir = tempfile::tempdir().expect("hub dir");
    let dev_dir = tempfile::tempdir().expect("dev dir");
    let (hub, client, token) = start_test_hub(hub_dir.path()).await;
    let hub_url = format!("http://{}", hub.api_addr());
    let (identity, membership) =
        berth_mesh::join_hub(dev_dir.path(), &hub_url, &token, "member", "0.45.0")
            .await
            .expect("join");
    let node = identity.node_id().to_string();
    let cred = membership.device_credential.clone();
    let (admin, admin_cred) = join_device(&client, &token, "admin").await;
    hub.store().set_controller(&admin, true).expect("grant");

    let put = |cred: &str, kind: SyncKind, id: &str| {
        let (client, cred, id) = (client.clone(), cred.to_owned(), id.to_owned());
        async move {
            match client.put_item(&cred, kind, &id, 0, json!({}), json!({})).await {
                Ok(WriteItemOutcome::Applied(_)) => true,
                Err(MeshError::Rejected(_)) => false,
                other => panic!("unexpected: {other:?}"),
            }
        }
    };
    let config = [
        SyncKind::Provider,
        SyncKind::Expert,
        SyncKind::Custom("prompt".into()),
        SyncKind::Custom("not_registered_yet".into()),
    ];
    for kind in config.clone() {
        assert!(!put(&cred, kind.clone(), "a").await, "{kind:?}");
        assert!(put(&admin_cred, kind.clone(), "a").await, "{kind:?}");
        assert!(matches!(
            client.delete_item(&cred, kind, "a", 1).await,
            Err(MeshError::Rejected(_))
        ));
    }
    for kind in [SyncKind::Knowledge, SyncKind::Todo] {
        assert!(put(&cred, kind, "a").await);
    }
    // 没升级的设备把停用的 `knowledge` 和待办放在同一批里读正文，两条都要给。
    let batch = reqwest::Client::new()
        .post(format!("{hub_url}/hub/sync/read"))
        .bearer_auth(&cred)
        .json(&json!([["knowledge", "a"], ["todo", "a"]]))
        .send()
        .await
        .expect("read batch");
    assert!(batch.status().is_success());
    let items: Vec<serde_json::Value> = batch.json().await.expect("items");
    assert!(items.len() == 2 && items.iter().all(|item| !item.is_null()));
    // 上报只能写自己名下的；别人的前缀、冒充相近前缀都不行。管理端只能删，不能替别人报。
    for kind in [SyncKind::DeviceProject, SyncKind::Custom("device_quota".into())] {
        let own = format!("{node}:x");
        assert!(put(&cred, kind.clone(), &own).await);
        for other in [format!("{admin}:x"), format!("{node}x"), "x".to_owned()] {
            assert!(!put(&cred, kind.clone(), &other).await, "{other}");
        }
        assert!(!put(&admin_cred, kind.clone(), &format!("{node}:y")).await);
        client.delete_item(&admin_cred, kind, &own, 1).await.expect("cleanup");
    }
    // 批量导入同一套规则：混进一条没权限的就整批拒绝。
    let import = |body: serde_json::Value| {
        reqwest::Client::new()
            .post(format!("{hub_url}/hub/sync/import"))
            .bearer_auth(&cred)
            .json(&body)
            .send()
    };
    let todo = json!({"kind": "todo", "id": "b", "meta": {}, "body": {}});
    let expert = json!({"kind": "expert", "id": "b", "meta": {}, "body": {}});
    let mixed = import(json!([todo, expert])).await.expect("import").status();
    assert_eq!(mixed, reqwest::StatusCode::FORBIDDEN);
    assert_eq!(
        hub.sync_store().get_item(SyncKind::Todo, "b", None).expect("get"),
        GetItemOutcome::NotFound
    );
    assert!(import(json!([todo])).await.expect("import").status().is_success());

    // 角色随目录下发；正在连接时授权、连上后撤权，都不用重连就生效。
    let engine = berth_mesh::HubSyncEngine::open(dev_dir.path(), Default::default()).expect("open");
    assert!(!engine.sync_once().await.expect("sync").can_configure);
    assert!(engine.status().enforces_access);

    // 角色由另一台管理端在自己那边改：普通设备改不了别人，管理端也撤不掉自己。
    let (admin, admin_cred) = join_device(&client, &token, "admin").await;
    hub.store().set_controller(&admin, true).expect("bootstrap admin");
    assert!(client.peers(&cred).await.expect("peers").assignable_roles);
    for (credential, target) in [(&cred, &node), (&cred, &admin), (&admin_cred, &admin)] {
        let denied = client.set_controller(credential, target, false).await;
        assert!(matches!(denied, Err(berth_mesh::MeshError::Rejected(_))), "{denied:?}");
    }
    assert!(client.set_controller(&admin_cred, "unknown", true).await.is_err());
    assert!(hub.store().is_controller(&admin).expect("role"));

    let handle = engine.spawn_background_loop();
    for granted in [true, false] {
        client.set_controller(&admin_cred, &node, granted).await.expect("change role");
        tokio::time::timeout(Duration::from_secs(20), async {
            while engine.status().can_configure != granted {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("role change reaches the device");
    }
    handle.shutdown().await;
    hub.shutdown().await.expect("shutdown");
}

/// 转发到守望节点的一小段线路：`cut` 里的方法一出现就断开，其余照常，用来模拟传到一半失败。
async fn flaky_line(hub: SocketAddr, cut: &'static str) -> SocketAddr {
    use tokio::io::{copy, AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind(loopback_ephemeral()).await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((inbound, _)) = listener.accept().await {
            tokio::spawn(async move {
                let (mut from_client, mut to_client) = inbound.into_split();
                let (mut from_hub, mut to_hub) = tokio::net::TcpStream::connect(hub).await.unwrap().into_split();
                let replies = tokio::spawn(async move { copy(&mut from_hub, &mut to_client).await });
                // 连接会复用，每个请求都要看。
                let mut data = vec![0; 64 * 1024];
                while let Ok(read @ 1..) = from_client.read(&mut data).await {
                    if data[..read].starts_with(cut.as_bytes()) || to_hub.write_all(&data[..read]).await.is_err() {
                        break;
                    }
                }
                replies.abort();
            });
        }
    });
    address
}

/// 大条目没传成不等于断线：待办照常能改；守望节点真没了才算。
#[tokio::test]
async fn a_failed_large_transfer_does_not_take_the_device_offline() {
    let dir = tempfile::tempdir().unwrap();
    let (hub, _, token) = start_test_hub(dir.path()).await;
    let (client_dir, line) = (tempfile::tempdir().unwrap(), flaky_line(hub.api_addr(), "PUT /hub/sync/items/skill/").await);
    let (identity, _) =
        berth_mesh::join_hub(client_dir.path(), &format!("http://{line}"), &token, "d", "0.46.0").await.unwrap();
    hub.store().set_controller(&identity.node_id().to_string(), true).unwrap();
    let engine = berth_mesh::HubSyncEngine::open(client_dir.path(), Default::default()).unwrap();
    engine.sync_once().await.unwrap();
    let skill = || SyncKind::Custom("skill".into());
    assert!(engine.put_item(skill(), "big", 0, json!({}), json!({})).await.is_err());
    assert!(engine.status().online);
    engine.put_item(SyncKind::Todo, "note", 0, json!({"title": "n"}), json!({"markdown": "x"})).await.unwrap();
    hub.shutdown().await.unwrap();
    assert!(engine.put_item(skill(), "big", 0, json!({}), json!({})).await.is_err());
    assert!(!engine.status().online);
}

/// 压不动、没有重复的内容。
fn noise(len: usize, mut seed: u64) -> Vec<u8> {
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    (0..len.div_ceil(8)).flat_map(|_| next().to_le_bytes()).take(len).collect()
}

/// 大条目按块传：改一点只传附近几块，本机已有的不下载，超过单个请求上限也行；没人引用的块会清掉。
#[tokio::test]
async fn large_items_travel_in_chunks_and_only_the_changed_ones() {
    let dir = tempfile::tempdir().unwrap();
    let (hub, _, token) = start_test_hub(dir.path()).await;
    let join = |name: &'static str, url: String| {
        let (hub, token) = (&hub, &token);
        async move {
            let home = tempfile::tempdir().unwrap();
            let (identity, _) = berth_mesh::join_hub(home.path(), &url, token, name, "0.46.0").await.unwrap();
            hub.store().set_controller(&identity.node_id().to_string(), true).unwrap();
            let engine = berth_mesh::HubSyncEngine::open(home.path(), Default::default()).unwrap();
            engine.sync_once().await.unwrap();
            (home, engine)
        }
    };
    let direct = format!("http://{}", hub.api_addr());
    let (_a, a) = join("a", direct.clone()).await;
    let skill = || SyncKind::Custom("skill".into());

    let v1 = noise(12 * 1024 * 1024, 7);
    let mut v2 = v1.clone();
    v2.splice(5_000_000..5_000_000, *b"inserted in the middle");
    let first = a.upload_chunks(v1.clone()).await.unwrap().unwrap();
    a.put_item(skill(), "big", 0, json!({}), first.clone()).await.unwrap();
    let second = a.upload_chunks(v2.clone()).await.unwrap().unwrap();
    let hashes = |body: &Value| -> std::collections::HashSet<String> {
        let chunks = body["chunked"]["chunks"].as_array().unwrap();
        chunks.iter().map(|chunk| chunk["hash"].as_str().unwrap().to_owned()).collect()
    };
    let changed = hashes(&second).difference(&hashes(&first)).count();
    assert!(hashes(&second).len() > 20 && changed <= 3, "{changed}");

    // 这条线路传不了块：都已经有的不用传，也不用下载。
    let no_put = flaky_line(hub.api_addr(), "PUT /hub/sync/chunks/").await;
    let (_b, b) = join("b", format!("http://{no_put}")).await;
    assert_eq!(b.upload_chunks(v2.clone()).await.unwrap().unwrap(), second);
    let no_get = flaky_line(hub.api_addr(), "GET /hub/sync/chunks/").await;
    let (_c, c) = join("c", format!("http://{no_get}")).await;
    assert_eq!(c.download_chunks(&second, v2.clone()).await.unwrap().unwrap(), v2);
    assert!(c.download_chunks(&second, v1.clone()).await.is_err(), "缺的几块要下载");
    assert!(c.status().online, "块没传成不算断线");
    assert_eq!(a.download_chunks(&second, Vec::new()).await.unwrap().unwrap(), v2);
    assert_eq!(a.download_chunks(&json!({"files": {}}), Vec::new()).await.unwrap(), None);

    // 条目换成第二版后，只有第一版用的块没人引用；刚用过的先不清。
    a.put_item(skill(), "big", 1, json!({}), second.clone()).await.unwrap();
    let store = hub.sync_store();
    assert_eq!(store.sweep_chunks(Duration::from_secs(3600)).unwrap(), 0);
    let stale = hashes(&first).difference(&hashes(&second)).count();
    assert!(stale > 0);
    assert_eq!(store.sweep_chunks(Duration::ZERO).unwrap(), stale);
    assert_eq!(a.download_chunks(&second, Vec::new()).await.unwrap().unwrap(), v2);

    // 引用了不存在的块：不写，也不当成永久失败。
    let error = a.put_item(skill(), "big", 2, json!({}), first).await.unwrap_err();
    assert!(!matches!(error, berth_mesh::HubSyncClientError::Mesh(berth_mesh::MeshError::Rejected(_))), "{error}");
    // 清单不合规矩、块与哈希对不上：拒绝。
    let forged = json!({"chunked": {"size": 1, "chunks": [{"hash": "../x", "size": 1}]}});
    assert!(a.put_item(skill(), "bad", 0, json!({}), forged).await.is_err());
    let credential = berth_mesh::MeshMembership::load(_a.path()).unwrap().unwrap().device_credential;
    let put = |auth: String| {
        let url = format!("{direct}/hub/sync/chunks/{}", "a".repeat(64));
        reqwest::Client::new().put(url).bearer_auth(auth).body("junk").send()
    };
    assert_eq!(put(credential).await.unwrap().status().as_u16(), 400);
    assert_eq!(put("nobody".into()).await.unwrap().status().as_u16(), 401);
}
