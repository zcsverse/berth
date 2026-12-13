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
            SyncKind::Knowledge,
            "note-1",
            0,
            json!({"title": "架构备忘"}),
            json!({"content": "NOTE_BODY_ONLY_ON_DEMAND"}),
        )
        .await
        .expect("put knowledge")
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
        .sync_changes(&cred_b, 0, Some(SyncKind::Knowledge), None)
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

    // 1. 缺失 Authorization 头：全部 5 个端点必须返回 401。
    for resp in [
        raw_http.get(format!("{base}/hub/sync/changes")).send().await.expect("changes"),
        raw_http.get(format!("{base}/hub/sync/events")).send().await.expect("events"),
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
    assert!(matches!(
        client
            .put_item(
                &cred_a,
                SyncKind::DeviceProject,
                "proj-1",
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
        .get_item(&cred_a, SyncKind::DeviceProject, "proj-1", None)
        .await
        .is_err());
    assert!(client
        .put_item(&cred_a, SyncKind::DeviceProject, "proj-1", 1, json!({}), json!({}))
        .await
        .is_err());
    assert!(client
        .delete_item(&cred_a, SyncKind::DeviceProject, "proj-1", 1)
        .await
        .is_err());
    assert!(client.subscribe_sync_events(&cred_a).await.is_err());

    hub.shutdown().await.expect("shutdown hub");
}

#[tokio::test]
async fn sync_engine_304_cache_sse_invalidation_offline_readonly_and_reconnect_catchup() {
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
            SyncKind::Knowledge,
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
    assert_eq!(engine_b.list_catalog(Some(SyncKind::Knowledge)).len(), 1);
    assert_eq!(engine_b.status().cached_body_count, 0, "目录同步绝不提前下载正文");

    // 2. B 首次按需读取正文（未命中缓存）；再次读取命中 304 NotModified（0 正文传输）。
    let first_read = engine_b
        .get_item(SyncKind::Knowledge, "doc-1")
        .await
        .expect("b first read");
    assert!(!first_read.from_cache);
    assert!(!first_read.not_modified);
    assert_eq!(first_read.item.as_ref().unwrap().body, json!({"markdown": "初始正文"}));
    assert_eq!(engine_b.status().cached_body_count, 1);

    let second_read = engine_b
        .get_item(SyncKind::Knowledge, "doc-1")
        .await
        .expect("b second read");
    assert!(second_read.from_cache);
    assert!(second_read.not_modified);
    assert_eq!(second_read.item.as_ref().unwrap().body, json!({"markdown": "初始正文"}));

    // 3. A 更新到 revision=2；B 收到 SSE 后自动使旧正文缓存失效。
    let updated = engine_a
        .put_item(
            SyncKind::Knowledge,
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
    assert_eq!(engine_b.status().cached_body_count, 0, "远端变更后旧正文缓存应立即失效");

    // 乐观锁冲突透传验证。
    let conflict = engine_b
        .put_item(
            SyncKind::Knowledge,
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
        .get_item(SyncKind::Knowledge, "doc-1")
        .await
        .expect("b fresh read");
    assert!(!fresh.from_cache);
    assert_eq!(fresh.item.as_ref().unwrap().body, json!({"markdown": "更新后正文"}));

    // 4. 停止 Hub 模拟断网：B 仍可离线读目录与已缓存正文，写操作被拒绝。
    hub.shutdown().await.expect("stop hub for offline test");
    let offline_read = engine_b
        .get_item(SyncKind::Knowledge, "doc-1")
        .await
        .expect("offline cache read");
    assert!(offline_read.from_cache);
    assert!(!offline_read.not_modified);
    assert_eq!(offline_read.item.as_ref().unwrap().body, json!({"markdown": "更新后正文"}));
    assert!(engine_b.status().readonly);

    let offline_write = engine_b
        .put_item(SyncKind::Knowledge, "doc-2", 0, json!({}), json!({}))
        .await
        .unwrap_err();
    assert!(matches!(offline_write, HubSyncClientError::OfflineReadOnly));

    let offline_miss = engine_b
        .get_item(SyncKind::Knowledge, "uncached-doc")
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
            SyncKind::Knowledge,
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
        .get_item(SyncKind::Knowledge, "secret-doc")
        .await
        .expect("cache before revoke")
        .item
        .is_some());
    assert!(outage_engine
        .get_item(SyncKind::Knowledge, "secret-doc")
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
        .get_item(SyncKind::Knowledge, "secret-doc")
        .await
        .unwrap_err();
    assert!(matches!(err_read, HubSyncClientError::Unauthorized(_)));
    let err_write = revoked_engine
        .put_item(SyncKind::Knowledge, "new-doc", 0, json!({}), json!({}))
        .await
        .unwrap_err();
    assert!(matches!(err_write, HubSyncClientError::Unauthorized(_)));

    revoked_loop.shutdown().await;

    // 2. 对照验证：真实停 Hub（网络中断）时，未撤权设备仍可离线读取已缓存正文。
    hub.shutdown().await.expect("stop hub");
    let offline_read = outage_engine
        .get_item(SyncKind::Knowledge, "secret-doc")
        .await
        .expect("offline cache still readable");
    assert!(offline_read.from_cache);
    assert_eq!(
        offline_read.item.as_ref().unwrap().body,
        json!({"markdown": "RESTRICTED_CONTENT"})
    );
    assert!(!outage_engine.status().unauthorized);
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
    let (_, membership) = berth_mesh::join_hub(dev_dir.path(), &hub_url, &token, "dev-kind", "0.42.0")
        .await
        .expect("join hub");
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
            SyncKind::Knowledge,
            "before-revoke",
            0,
            json!({"title": "Before Revoke"}),
            json!({"markdown": "INITIAL_SECRET"}),
        )
        .await
        .expect("put initial");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while revoked_engine
        .list_catalog(Some(SyncKind::Knowledge))
        .is_empty()
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(revoked_engine
        .get_item(SyncKind::Knowledge, "before-revoke")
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
            SyncKind::Knowledge,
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
        .get_item(SyncKind::Knowledge, "before-revoke")
        .await
        .unwrap_err();
    assert!(matches!(read_err, HubSyncClientError::Unauthorized(_)));
    let write_err = revoked_engine
        .put_item(SyncKind::Knowledge, "blocked", 0, json!({}), json!({}))
        .await
        .unwrap_err();
    assert!(matches!(write_err, HubSyncClientError::Unauthorized(_)));

    revoked_loop.shutdown().await;
    hub.shutdown().await.expect("shutdown hub");
}
