//! 阶段 M1 端到端验收测试（AC-M01 ~ AC-M03）：
//! - AC-M01：两个本地 MeshEndpoint 经 iroh_connector 与 IrohNodeListener 跑通 berth_node::client::Client
//!   的 Ping/Pong、普通 Request/Reply 与 Connect/Send/Shut 隧道字节流收发；
//! - AC-M02：未在白名单中的 NodeId 发起连接时被立即拒绝，无法进入 berth-node 会话握手；
//! - AC-M03：NodeIdentity 持久化重启后 NodeId 一致，Unix 下密钥文件权限严格为 0600。

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use berth_mesh::{
    iroh_connector, IrohNodeListener, MeshEndpoint, MeshEndpointConfig, NodeIdentity,
    PeerAllowlist,
};
use berth_node::api::{self, ApiError, Lane, Push, Reply, Request};
use berth_node::client::{Client, Link, Status};
use berth_node::{Decoder, Event, Outgoing, Session};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn localhost_addr() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

/// 在一条已通过白名单校验的 [`Link`] 上驱动标准 `berth_node::Session::server()` 会话循环。
///
/// 支持普通请求回复（`Dirs` / `Device`）以及回显型隧道流（`Connect` / `Send` / `Shut`）。
async fn run_echo_node_session(link: Link) {
    let Link {
        mut reader,
        mut writer,
        guard: _guard,
        ..
    } = link;
    let mut session = Session::server();
    let mut decoder = Decoder::synced();
    let mut buf = vec![0u8; 64 * 1024];
    // 记录每条已打开隧道的累计推回偏移量，用于模拟真实服务端 Push::Data / Push::Closed。
    let mut tunnel_offsets: HashMap<u64, u64> = HashMap::new();
    let mut push_id: u64 = 10_000;

    loop {
        while let Some(event) = session.poll_event() {
            let Event::Message(message) = event else {
                continue;
            };
            if message.reply {
                continue;
            }
            let decoded = api::decode::<Request>(&message.payload);
            match decoded {
                Ok((Request::Dirs { path }, _)) => {
                    let payload = api::encode(
                        &Reply::Ok(json!({
                            "path": path.unwrap_or_else(|| "/home/berth".to_owned()),
                            "entries": ["docs", "src"],
                        })),
                        b"raw-dirs-body",
                    );
                    session.send(Outgoing::reply(message.id, message.priority, payload));
                }
                Ok((Request::Connect { stream, .. }, _)) => {
                    tunnel_offsets.insert(stream, 0);
                    let payload = api::encode(&Reply::Ok(json!({ "connected": true })), &[]);
                    session.send(Outgoing::reply(message.id, message.priority, payload));
                }
                Ok((Request::Send { stream, lane, .. }, body)) => {
                    if let Some(out_offset) = tunnel_offsets.get_mut(&stream) {
                        let chunk_offset = *out_offset;
                        *out_offset += body.len() as u64;
                        let reply_payload = api::encode(&Reply::Ok(json!({})), &[]);
                        session.send(Outgoing::reply(message.id, message.priority, reply_payload));

                        push_id += 1;
                        let push_payload = api::encode(
                            &Push::Data {
                                stream,
                                offset: chunk_offset,
                            },
                            body,
                        );
                        session.send(Outgoing::request(push_id, lane.into(), push_payload));
                    } else {
                        let err = api::encode(
                            &Reply::Err(ApiError::new("not_found", "unknown stream")),
                            &[],
                        );
                        session.send(Outgoing::reply(message.id, message.priority, err));
                    }
                }
                Ok((Request::Shut { stream }, _)) => {
                    let final_offset = tunnel_offsets.remove(&stream).unwrap_or(0);
                    let reply_payload = api::encode(&Reply::Ok(json!({})), &[]);
                    session.send(Outgoing::reply(message.id, message.priority, reply_payload));

                    push_id += 1;
                    let push_payload = api::encode(
                        &Push::Closed {
                            stream,
                            offset: final_offset,
                        },
                        &[],
                    );
                    session.send(Outgoing::request(
                        push_id,
                        berth_node::Priority::Normal,
                        push_payload,
                    ));
                }
                Ok((_, _)) => {
                    let payload = api::encode(&Reply::Ok(json!({ "ok": true })), &[]);
                    session.send(Outgoing::reply(message.id, message.priority, payload));
                }
                Err(err) => {
                    let payload = api::encode(&Reply::Err(err), &[]);
                    session.send(Outgoing::reply(message.id, message.priority, payload));
                }
            }
        }

        while let Some(bytes) = session.poll_transmit(Instant::now()) {
            if writer.write_all(&bytes).await.is_err() {
                return;
            }
        }
        if writer.flush().await.is_err() {
            return;
        }

        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                decoder.push(&buf[..n]);
                while let Ok(Some(frame)) = decoder.next_frame() {
                    if session.handle(Instant::now(), frame).is_err() {
                        return;
                    }
                }
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac_m01_client_ping_request_reply_and_tunnel_over_iroh() {
    let server_ep = MeshEndpoint::bind(
        MeshEndpointConfig::new(NodeIdentity::generate()).with_bind_addr(localhost_addr()),
    )
    .await
    .expect("bind server endpoint");
    let client_ep = MeshEndpoint::bind(
        MeshEndpointConfig::new(NodeIdentity::generate()).with_bind_addr(localhost_addr()),
    )
    .await
    .expect("bind client endpoint");

    // 仅将合法客户端加入服务端白名单。
    let allowlist = PeerAllowlist::from_iter([client_ep.node_id()]);
    let listener = IrohNodeListener::new(server_ep.endpoint().clone(), allowlist);
    let expected_client_id = client_ep.node_id();

    let server_task = tokio::spawn(async move {
        let accepted = listener
            .accept()
            .await
            .expect("accept authorized peer")
            .expect("listener should yield link");
        assert_eq!(accepted.peer_id(), expected_client_id);
        run_echo_node_session(accepted.into_link()).await;
    });

    let connector = iroh_connector(client_ep.endpoint().clone(), server_ep.addr());
    let (client, mut pushes) = Client::start_as(connector, berth_node::client::TransportKind::Mesh);

    // 1. 等待握手完成进入 Online。
    let mut status_rx = client.status();
    tokio::time::timeout(Duration::from_secs(5), async {
        status_rx
            .wait_for(|status| status.is_online())
            .await
            .expect("status channel open");
    })
    .await
    .expect("client should become online");

    // 2. 验证应用层 Ping / Pong：在 Online 状态调用 retry() 立即触发一次心跳探测，
    // 收到服务端 Pong 后 Status::Online 会带回实时 rtt_ms。
    client.retry();
    tokio::time::timeout(Duration::from_secs(5), async {
        status_rx
            .wait_for(|status| {
                matches!(
                    status,
                    Status::Online { rtt_ms: Some(_), .. } | Status::Degraded { .. }
                )
            })
            .await
            .expect("status channel open");
    })
    .await
    .expect("ping/pong should update rtt_ms");

    let status = serde_json::to_value(&*status_rx.borrow()).unwrap();
    assert_eq!(status["transport"], "mesh");
    assert_eq!(status["mesh_path"], "direct");

    // 3. 验证普通 Request / Reply（含 JSON 头与原始字节体）。
    let (value, body) = client
        .request(
            &Request::Dirs {
                path: Some("/workspace".to_owned()),
            },
            &[],
            Duration::from_secs(5),
        )
        .await
        .expect("dirs request should succeed");
    assert_eq!(value["path"], "/workspace");
    assert_eq!(value["entries"], json!(["docs", "src"]));
    assert_eq!(body, b"raw-dirs-body");

    // 4. 验证 Connect / Send / Shut 隧道字节流收发。
    let (connect_val, _) = client
        .request(
            &Request::Connect {
                stream: 42,
                lane: Lane::Interactive,
            },
            &[],
            Duration::from_secs(5),
        )
        .await
        .expect("tunnel connect should succeed");
    assert_eq!(connect_val["connected"], true);

    let chunk_a = b"hello-over-iroh-tunnel-";
    let chunk_b = b"part-2-payload!\n";
    client
        .request(
            &Request::Send {
                stream: 42,
                lane: Lane::Interactive,
                offset: 0,
            },
            chunk_a,
            Duration::from_secs(5),
        )
        .await
        .expect("send chunk a");
    client
        .request(
            &Request::Send {
                stream: 42,
                lane: Lane::Interactive,
                offset: chunk_a.len() as u64,
            },
            chunk_b,
            Duration::from_secs(5),
        )
        .await
        .expect("send chunk b");

    let mut received = Vec::new();
    let mut expected_offset = 0u64;
    while received.len() < chunk_a.len() + chunk_b.len() {
        let (push, data) = tokio::time::timeout(Duration::from_secs(5), pushes.recv())
            .await
            .expect("receive tunnel push in time")
            .expect("push channel open");
        match push {
            Push::Data { stream, offset } => {
                assert_eq!(stream, 42);
                assert_eq!(offset, expected_offset);
                expected_offset += data.len() as u64;
                received.extend_from_slice(&data);
            }
            other => panic!("unexpected push before data complete: {other:?}"),
        }
    }
    let mut expected_bytes = Vec::new();
    expected_bytes.extend_from_slice(chunk_a);
    expected_bytes.extend_from_slice(chunk_b);
    assert_eq!(received, expected_bytes);

    client
        .request(&Request::Shut { stream: 42 }, &[], Duration::from_secs(5))
        .await
        .expect("shut tunnel");
    let (closed_push, _) = tokio::time::timeout(Duration::from_secs(5), pushes.recv())
        .await
        .expect("receive tunnel closed in time")
        .expect("push channel open");
    assert_eq!(
        closed_push,
        Push::Closed {
            stream: 42,
            offset: expected_bytes.len() as u64,
        }
    );

    drop(client);
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    client_ep.close().await;
    server_ep.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac_m02_unauthorized_node_is_rejected_before_handshake() {
    let server_ep = MeshEndpoint::bind(
        MeshEndpointConfig::new(NodeIdentity::generate()).with_bind_addr(localhost_addr()),
    )
    .await
    .expect("bind server endpoint");
    let rogue_ep = MeshEndpoint::bind(
        MeshEndpointConfig::new(NodeIdentity::generate()).with_bind_addr(localhost_addr()),
    )
    .await
    .expect("bind rogue endpoint");
    let allowed_ep = MeshEndpoint::bind(
        MeshEndpointConfig::new(NodeIdentity::generate()).with_bind_addr(localhost_addr()),
    )
    .await
    .expect("bind allowed endpoint");

    // 白名单仅包含 allowed_ep，不包含 rogue_ep。
    let allowlist = PeerAllowlist::from_iter([allowed_ep.node_id()]);
    let listener = IrohNodeListener::new(server_ep.endpoint().clone(), allowlist);
    let accepted_count = Arc::new(AtomicUsize::new(0));
    let accepted_count_server = accepted_count.clone();
    let expected_allowed_id = allowed_ep.node_id();

    let server_task = tokio::spawn(async move {
        // 未授权连接会在 listener 内部被立即拒绝，不会返回给调用方；
        // 只有合法节点才会被 accept() 返回。
        if let Ok(Some(accepted)) = listener.accept().await {
            accepted_count_server.fetch_add(1, Ordering::SeqCst);
            assert_eq!(accepted.peer_id(), expected_allowed_id);
            run_echo_node_session(accepted.into_link()).await;
        }
    });

    // 1. 未授权节点尝试建立 berth-node 连接，必须无法进入在线态并收到拒绝原因。
    let mut rogue_connector = iroh_connector(rogue_ep.endpoint().clone(), server_ep.addr());
    let rogue_result = tokio::time::timeout(Duration::from_secs(5), async {
        match (rogue_connector)().await {
            Ok(mut link) => {
                // 写入数据触发流创建后，服务端已在白名单校验阶段关闭连接。
                let _ = link.writer.write_all(b"BNOD-unauthorized-probe").await;
                let _ = link.writer.flush().await;
                let mut buf = [0u8; 64];
                let read = link.reader.read(&mut buf).await;
                // 给监控任务一点时间写入关闭原因。
                tokio::time::sleep(Duration::from_millis(50)).await;
                let reason = link
                    .reason
                    .as_ref()
                    .and_then(|r| r.lock().ok().map(|s| s.clone()))
                    .unwrap_or_default();
                (read, reason)
            }
            Err(err) => (Err(err), String::new()),
        }
    })
    .await
    .expect("rogue attempt should terminate quickly");

    assert!(
        matches!(rogue_result.0, Ok(0) | Err(_)),
        "未授权连接不得读取到任何服务端握手数据: {:?}",
        rogue_result
    );
    assert_eq!(
        accepted_count.load(Ordering::SeqCst),
        0,
        "未授权节点绝不能进入 berth-node 业务会话"
    );

    // 2. 合法白名单节点紧接着连接仍应正常工作，验证拒绝未授权节点不影响正常监听。
    let (client, _pushes) = Client::start(iroh_connector(
        allowed_ep.endpoint().clone(),
        server_ep.addr(),
    ));
    let (value, _) = client
        .request(&Request::Dirs { path: None }, &[], Duration::from_secs(5))
        .await
        .expect("authorized node should succeed");
    assert_eq!(value["path"], "/home/berth");
    assert_eq!(accepted_count.load(Ordering::SeqCst), 1);

    drop(client);
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    rogue_ep.close().await;
    allowed_ep.close().await;
    server_ep.close().await;
}

#[test]
fn ac_m03_node_identity_restart_consistency_and_0600_permission() {
    let dir = tempfile::tempdir().expect("tempdir");
    let key_path = dir.path().join("node_identity.key");

    let first = NodeIdentity::load_or_create(&key_path).expect("first create");
    let first_id = first.node_id();
    drop(first);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // 首次创建即必须为 0600。
        let mode = std::fs::metadata(&key_path)
            .expect("stat")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);

        // 即使外部误改宽松权限，再次加载时也应自动收紧回 0600。
        std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o644))
            .expect("loosen perms for test");
    }

    let reloaded = NodeIdentity::load_or_create(&key_path).expect("reload after restart");
    assert_eq!(reloaded.node_id(), first_id);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&key_path)
            .expect("stat")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
}
