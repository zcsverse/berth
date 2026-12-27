//! 阶段 M2 端到端验收测试（AC-M04 ~ AC-M06）：
//! - AC-M04：未持合法令牌调用 `/hub/join` 返回 401；令牌吊销后无法再次入网；未授权调用 `/hub/heartbeat` 与 `/hub/peers` 返回 401。
//! - AC-M05：节点 A、B 入网并心跳后调用 `/hub/peers` 可互相发现对方 `node_id`、在线状态与 `relay_url`。
//! - AC-M06：节点 A、B 强制仅经本地自建 `iroh-relay` 中继建立 `berth-node` 加密连接并通信；未注册节点 C 连接中继被拒绝。

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

use berth_mesh::hub::{
    HeartbeatRequest, HeartbeatResponse, HubConfig, HubServer, JoinRequest, JoinResponse,
    PeersResponse,
};
use berth_mesh::{
    iroh_connector_with_relay, IrohNodeListener, MeshEndpoint, MeshEndpointConfig, NodeIdentity,
    PeerAllowlist, RelayUrl,
};
use berth_node::api::{self, Reply, Request};
use berth_node::client::{Client, Link};
use berth_node::{Decoder, Event, Outgoing, Session};
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper::client::conn::http1;
use hyper::{Method, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

fn localhost_any_port() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
}

async fn http_json(
    addr: SocketAddr,
    method: Method,
    path: &str,
    bearer: Option<&str>,
    body: Option<Vec<u8>>,
) -> (StatusCode, Vec<u8>) {
    http_json_host(addr, addr, method, path, bearer, body).await
}

async fn http_json_host(
    addr: SocketAddr,
    host: SocketAddr,
    method: Method,
    path: &str,
    bearer: Option<&str>,
    body: Option<Vec<u8>>,
) -> (StatusCode, Vec<u8>) {
    let stream = TcpStream::connect(addr).await.expect("connect hub api");
    let (mut sender, conn) = http1::handshake(TokioIo::new(stream))
        .await
        .expect("http1 handshake");
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut builder = hyper::Request::builder()
        .method(method)
        .uri(path)
        .header("host", host.to_string())
        .header("content-type", "application/json");
    if let Some(token) = bearer {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    let req = builder
        .body(Full::new(Bytes::from(body.unwrap_or_default())))
        .expect("build request");

    let resp = sender.send_request(req).await.expect("send request");
    let status = resp.status();
    let collected = resp
        .into_body()
        .collect()
        .await
        .expect("read body")
        .to_bytes()
        .to_vec();
    (status, collected)
}

async fn run_simple_node_session(link: Link) {
    let Link {
        mut reader,
        mut writer,
        guard: _guard,
        ..
    } = link;
    let mut session = Session::server();
    let mut decoder = Decoder::synced();
    let mut buf = vec![0u8; 64 * 1024];

    loop {
        while let Some(event) = session.poll_event() {
            let Event::Message(message) = event else {
                continue;
            };
            if message.reply {
                continue;
            }
            if let Ok((Request::Dirs { path }, _)) = api::decode::<Request>(&message.payload) {
                let payload = api::encode(
                    &Reply::Ok(json!({
                        "via": "hub-relay",
                        "path": path.unwrap_or_else(|| "/srv/relayed".to_owned()),
                    })),
                    b"relayed-ok",
                );
                session.send(Outgoing::reply(message.id, message.priority, payload));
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
async fn ac_m04_token_auth_and_revocation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let hub = HubServer::start(HubConfig::new(
        localhost_any_port(),
        localhost_any_port(),
        dir.path().to_path_buf(),
    ))
    .await
    .expect("start hub");
    let api_addr = hub.api_addr();

    let node_a = NodeIdentity::generate();
    let node_b = NodeIdentity::generate();

    // 1. 伪造令牌调用 /hub/join 必须返回 401。
    let bad_join = serde_json::to_vec(&JoinRequest {
        token: "bht_forged_invalid_token".into(),
        node_id: node_a.node_id().to_string(),
        name: "node-a".into(),
        os: "linux".into(),
        arch: "x86_64".into(),
        version: "0.40.5".into(),
    })
    .unwrap();
    let (status, _) = http_json(api_addr, Method::POST, "/hub/join", None, Some(bad_join)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 2. 缺失凭据调用 /hub/heartbeat 与 /hub/peers 必须返回 401。
    let (hb_status, _) = http_json(api_addr, Method::POST, "/hub/heartbeat", None, None).await;
    assert_eq!(hb_status, StatusCode::UNAUTHORIZED);
    let (peers_status, _) = http_json(api_addr, Method::GET, "/hub/peers", None, None).await;
    assert_eq!(peers_status, StatusCode::UNAUTHORIZED);

    // 3. 签发合法令牌并成功入网。
    let created = hub
        .store()
        .create_token(Some("lab".into()), Some(600))
        .expect("create token");
    let good_join = serde_json::to_vec(&JoinRequest {
        token: created.token.clone(),
        node_id: node_a.node_id().to_string(),
        name: "node-a".into(),
        os: "linux".into(),
        arch: "x86_64".into(),
        version: "0.40.5".into(),
    })
    .unwrap();
    let (status, body) = http_json(api_addr, Method::POST, "/hub/join", None, Some(good_join)).await;
    assert_eq!(status, StatusCode::OK);
    let resp: JoinResponse = serde_json::from_slice(&body).expect("parse join resp");
    assert_eq!(resp.node_id, node_a.node_id().to_string());
    assert!(!resp.credential.is_empty());
    assert_eq!(resp.relay_url, hub.relay_url().to_string());

    // 4. 吊销令牌后，新设备持该令牌入网必须返回 401。
    assert!(hub
        .store()
        .revoke_token(&created.record.id)
        .expect("revoke token"));
    let revoked_join = serde_json::to_vec(&JoinRequest {
        token: created.token,
        node_id: node_b.node_id().to_string(),
        name: "node-b".into(),
        os: "macos".into(),
        arch: "aarch64".into(),
        version: "0.40.5".into(),
    })
    .unwrap();
    let (status, _) = http_json(
        api_addr,
        Method::POST,
        "/hub/join",
        None,
        Some(revoked_join),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    hub.shutdown().await.expect("shutdown hub");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac_m05_two_nodes_join_and_discover_each_other() {
    let dir = tempfile::tempdir().expect("tempdir");
    let hub = HubServer::start(HubConfig::new(
        localhost_any_port(),
        localhost_any_port(),
        dir.path().to_path_buf(),
    ))
    .await
    .expect("start hub");
    let api_addr = hub.api_addr();

    let created = hub
        .store()
        .create_token(Some("mesh".into()), None)
        .expect("create token");
    let node_a = NodeIdentity::generate();
    let node_b = NodeIdentity::generate();

    let join_a = serde_json::to_vec(&JoinRequest {
        token: created.token.clone(),
        node_id: node_a.node_id().to_string(),
        name: "mac-mini".into(),
        os: "macos".into(),
        arch: "aarch64".into(),
        version: "0.40.5".into(),
    })
    .unwrap();
    let (st_a, body_a) = http_json(api_addr, Method::POST, "/hub/join", None, Some(join_a)).await;
    assert_eq!(st_a, StatusCode::OK);
    let resp_a: JoinResponse = serde_json::from_slice(&body_a).unwrap();

    let join_b = serde_json::to_vec(&JoinRequest {
        token: created.token.clone(),
        node_id: node_b.node_id().to_string(),
        name: "linux-box".into(),
        os: "linux".into(),
        arch: "x86_64".into(),
        version: "0.40.5".into(),
    })
    .unwrap();
    let (st_b, body_b) = http_json(api_addr, Method::POST, "/hub/join", None, Some(join_b)).await;
    assert_eq!(st_b, StatusCode::OK);
    let resp_b: JoinResponse = serde_json::from_slice(&body_b).unwrap();

    // 双方发送心跳。
    let hb_body = serde_json::to_vec(&HeartbeatRequest {
        node_id: Some(node_a.node_id().to_string()),
        name: None,
        version: None,
    })
    .unwrap();
    let (hb_st, hb_resp_bytes) = http_json(
        api_addr,
        Method::POST,
        "/hub/heartbeat",
        Some(&resp_a.credential),
        Some(hb_body),
    )
    .await;
    assert_eq!(hb_st, StatusCode::OK);
    let hb_resp: HeartbeatResponse = serde_json::from_slice(&hb_resp_bytes).unwrap();
    assert!(hb_resp.ok);

    // 节点 A 查询 /hub/peers，应同时看到自己和节点 B 且均为在线。
    let (p_st, p_body) = http_json(
        api_addr,
        Method::GET,
        "/hub/peers",
        Some(&resp_a.credential),
        None,
    )
    .await;
    assert_eq!(p_st, StatusCode::OK);
    let peers_a: PeersResponse = serde_json::from_slice(&p_body).unwrap();
    assert_eq!(peers_a.peers.len(), 2);
    let found_b = peers_a
        .peers
        .iter()
        .find(|p| p.node_id == node_b.node_id().to_string())
        .expect("node A should discover node B");
    assert_eq!(found_b.name, "linux-box");
    assert!(found_b.online);
    assert_eq!(found_b.relay_url, hub.relay_url().to_string());

    // 节点 B 查询 /hub/peers，也应发现节点 A。
    let (p_st_b, p_body_b) = http_json(
        api_addr,
        Method::GET,
        "/hub/peers",
        Some(&resp_b.credential),
        None,
    )
    .await;
    assert_eq!(p_st_b, StatusCode::OK);
    let peers_b: PeersResponse = serde_json::from_slice(&p_body_b).unwrap();
    assert!(peers_b
        .peers
        .iter()
        .any(|p| p.node_id == node_a.node_id().to_string() && p.name == "mac-mini" && p.online));

    hub.shutdown().await.expect("shutdown hub");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac_m06_forced_hub_relay_communication_and_unregistered_node_denied() {
    let dir = tempfile::tempdir().expect("tempdir");
    let hub = HubServer::start(HubConfig::new(
        localhost_any_port(),
        localhost_any_port(),
        dir.path().to_path_buf(),
    ))
    .await
    .expect("start hub");
    let api_addr = hub.api_addr();
    let relay_url: RelayUrl = hub.relay_url().clone();

    let created = hub
        .store()
        .create_token(Some("relay-test".into()), None)
        .expect("create token");
    let id_a = NodeIdentity::generate();
    let id_b = NodeIdentity::generate();
    let id_rogue = NodeIdentity::generate();

    // 仅注册节点 A 与节点 B，不注册节点 C（id_rogue）。
    for (id, name) in [(&id_a, "node-a"), (&id_b, "node-b")] {
        let join = serde_json::to_vec(&JoinRequest {
            token: created.token.clone(),
            node_id: id.node_id().to_string(),
            name: name.into(),
            os: "linux".into(),
            arch: "x86_64".into(),
            version: "0.40.5".into(),
        })
        .unwrap();
        let (st, _) = http_json(api_addr, Method::POST, "/hub/join", None, Some(join)).await;
        assert_eq!(st, StatusCode::OK);
    }

    // 节点 A 与节点 B 均开启纯中继模式（disable_ip_transports = true），强制流量全部经过自建 Hub 中继。
    let ep_a = MeshEndpoint::bind(
        MeshEndpointConfig::new(id_a.clone())
            .with_relay_url(Some(relay_url.clone()))
            .with_relay_only(true),
    )
    .await
    .expect("bind ep A");
    let ep_b = MeshEndpoint::bind(
        MeshEndpointConfig::new(id_b.clone())
            .with_relay_url(Some(relay_url.clone()))
            .with_relay_only(true),
    )
    .await
    .expect("bind ep B");

    // 等待两端连上自建中继。
    tokio::time::timeout(Duration::from_secs(10), ep_a.endpoint().online())
        .await
        .expect("ep A online on hub relay");
    tokio::time::timeout(Duration::from_secs(10), ep_b.endpoint().online())
        .await
        .expect("ep B online on hub relay");

    // 确认两端都没有任何本地直连 IP 地址，确保 100% 经中继通信。
    assert!(
        ep_b.addr().ip_addrs().next().is_none(),
        "relay-only 模式不应暴露任何直连 IP"
    );

    let listener = IrohNodeListener::new(
        ep_b.endpoint().clone(),
        PeerAllowlist::from_iter([ep_a.node_id()]),
    );
    let server_task = tokio::spawn(async move {
        let accepted = listener
            .accept()
            .await
            .expect("accept over relay")
            .expect("yield link");
        run_simple_node_session(accepted.into_link()).await;
    });

    // 仅凭目标 NodeId + 自建中继 URL 建立 berth-node 加密连接。
    let connector =
        iroh_connector_with_relay(ep_a.endpoint().clone(), ep_b.node_id(), Some(relay_url.clone()));
    let (client, _pushes) = Client::start_as(connector, berth_node::client::TransportKind::Mesh);

    let (value, body) = client
        .request(
            &Request::Dirs {
                path: Some("/via-relay".to_owned()),
            },
            &[],
            Duration::from_secs(10),
        )
        .await
        .expect("request over self-hosted relay should succeed");
    assert_eq!(value["via"], "hub-relay");
    assert_eq!(value["path"], "/via-relay");
    assert_eq!(body, b"relayed-ok");
    let status = serde_json::to_value(&*client.status().borrow()).unwrap();
    assert_eq!(status["transport"], "mesh");
    assert_eq!(status["mesh_path"], "relay");

    // 验证未注册节点 C（id_rogue）连接自建中继时被中继 AccessControl 拒绝，无法上线。
    let ep_rogue = MeshEndpoint::bind(
        MeshEndpointConfig::new(id_rogue)
            .with_relay_url(Some(relay_url))
            .with_relay_only(true),
    )
    .await
    .expect("bind rogue ep");
    let rogue_online =
        tokio::time::timeout(Duration::from_millis(800), ep_rogue.endpoint().online()).await;
    assert!(
        rogue_online.is_err(),
        "未注册节点 C 不应通过自建中继白名单上线"
    );

    drop(client);
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    ep_rogue.close().await;
    ep_a.close().await;
    ep_b.close().await;
    hub.shutdown().await.expect("shutdown hub");
}

/// 在远端设备侧模拟 `berth-node` 隧道服务端（`Request::Connect`/`Send`/`Shut`），
/// 将每条隧道直接桥接到本地模拟的 `remote.sock` HTTP + WebSocket 服务。
async fn run_tunnel_to_mock_remote_sock(link: Link) {
    use std::collections::{BTreeMap, HashMap};
    use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

    let Link {
        mut reader,
        mut writer,
        guard: _guard,
        ..
    } = link;
    let mut session = Session::server();
    let mut decoder = Decoder::synced();
    let mut buf = vec![0u8; 64 * 1024];

    let (push_tx, mut push_rx) = unbounded_channel::<(berth_node::api::Push, Vec<u8>)>();
    let mut streams: HashMap<u64, UnboundedSender<(u64, Vec<u8>)>> = HashMap::new();
    let mut next_push_id = 50_000u64;

    loop {
        while let Ok((push, body)) = push_rx.try_recv() {
            next_push_id += 1;
            let payload = api::encode(&push, &body);
            session.send(Outgoing::request(
                next_push_id,
                berth_node::Priority::Interactive,
                payload,
            ));
        }
        while let Some(event) = session.poll_event() {
            let Event::Message(message) = event else {
                continue;
            };
            if message.reply {
                continue;
            }
            match api::decode::<Request>(&message.payload) {
                Ok((Request::Connect { stream, .. }, _)) => {
                    let (write_tx, mut write_rx) = unbounded_channel::<(u64, Vec<u8>)>();
                    streams.insert(stream, write_tx);
                    let ptx = push_tx.clone();
                    tokio::spawn(async move {
                        let (mut mock_sock, peer_end) = tokio::io::duplex(64 * 1024);
                        let (mut p_read, mut p_write) = tokio::io::split(peer_end);
                        // 写协程：按 offset 顺序写入模拟 remote.sock。
                        tokio::spawn(async move {
                            let mut next = 0u64;
                            let mut pending: BTreeMap<u64, Vec<u8>> = BTreeMap::new();
                            while let Some((off, data)) = write_rx.recv().await {
                                pending.insert(off, data);
                                while let Some(chunk) = pending.remove(&next) {
                                    next += chunk.len() as u64;
                                    if p_write.write_all(&chunk).await.is_err() {
                                        return;
                                    }
                                }
                            }
                            let _ = p_write.shutdown().await;
                        });
                        // 读协程：把模拟 remote.sock 返回的字节推回 Push::Data / Push::Closed。
                        tokio::spawn(async move {
                            let mut out = vec![0u8; 16 * 1024];
                            let mut off = 0u64;
                            loop {
                                match p_read.read(&mut out).await {
                                    Ok(0) | Err(_) => break,
                                    Ok(n) => {
                                        let _ = ptx.send((
                                            berth_node::api::Push::Data {
                                                stream,
                                                offset: off,
                                            },
                                            out[..n].to_vec(),
                                        ));
                                        off += n as u64;
                                    }
                                }
                            }
                            let _ = ptx.send((
                                berth_node::api::Push::Closed {
                                    stream,
                                    offset: off,
                                },
                                Vec::new(),
                            ));
                        });

                        // 模拟远端 remote.sock：处理 HTTP `/__berth/invoke/ping` 与 WebSocket `/__berth/term`。
                        let mut req_buf = Vec::new();
                        let mut tmp = [0u8; 2048];
                        loop {
                            match mock_sock.read(&mut tmp).await {
                                Ok(0) | Err(_) => return,
                                Ok(n) => {
                                    req_buf.extend_from_slice(&tmp[..n]);
                                    if req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                                        break;
                                    }
                                }
                            }
                        }
                        let head = String::from_utf8_lossy(&req_buf);
                        // 严禁把 Hub 自身的会话/路由 Cookie 透传给远端设备。
                        assert!(
                            !head.contains("berth_hub_session")
                                && !head.contains("berth_hub_device"),
                            "Hub Cookie 不得泄露到远端: {head}"
                        );
                        if head.starts_with("POST /__berth/invoke/ping ") {
                            let body = r#"{"ok":true,"device":"inner-linux","cmd":"ping"}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = mock_sock.write_all(resp.as_bytes()).await;
                            let _ = mock_sock.flush().await;
                        } else if head.starts_with("GET /workspace ") {
                            let body = "<html><body>berth-workspace-ok</body></html>";
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = mock_sock.write_all(resp.as_bytes()).await;
                            let _ = mock_sock.flush().await;
                        } else if head.starts_with("GET /_next/static/app.js ") {
                            let body = "console.log('berth-next-chunk');";
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/javascript\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = mock_sock.write_all(resp.as_bytes()).await;
                            let _ = mock_sock.flush().await;
                        } else if head.starts_with("GET /__berth/term ")
                            && head.to_ascii_lowercase().contains("upgrade: websocket")
                        {
                            let resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: mock-accept\r\n\r\n";
                            let _ = mock_sock.write_all(resp.as_bytes()).await;
                            let _ = mock_sock.flush().await;
                            // 升级成功后双向回显终端字节流（加 `term:` 前缀）。
                            let mut ws_buf = [0u8; 1024];
                            if let Ok(n) = mock_sock.read(&mut ws_buf).await {
                                if n > 0 {
                                    let mut echo = b"term:".to_vec();
                                    echo.extend_from_slice(&ws_buf[..n]);
                                    let _ = mock_sock.write_all(&echo).await;
                                    let _ = mock_sock.flush().await;
                                }
                            }
                        }
                    });
                    let reply = api::encode(&Reply::Ok(json!({})), &[]);
                    session.send(Outgoing::reply(message.id, message.priority, reply));
                }
                Ok((Request::Send { stream, offset, .. }, body)) => {
                    if let Some(tx) = streams.get(&stream) {
                        let _ = tx.send((offset, body.to_vec()));
                    }
                    let reply = api::encode(&Reply::Ok(json!({})), &[]);
                    session.send(Outgoing::reply(message.id, message.priority, reply));
                }
                Ok((Request::Shut { stream }, _)) => {
                    streams.remove(&stream);
                    let reply = api::encode(&Reply::Ok(json!({})), &[]);
                    session.send(Outgoing::reply(message.id, message.priority, reply));
                }
                _ => {
                    let reply = api::encode(&Reply::Ok(json!({})), &[]);
                    session.send(Outgoing::reply(message.id, message.priority, reply));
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

        tokio::select! {
            pushed = push_rx.recv() => {
                if let Some((push, body)) = pushed {
                    next_push_id += 1;
                    let payload = api::encode(&push, &body);
                    session.send(Outgoing::request(next_push_id, berth_node::Priority::Interactive, payload));
                }
            }
            read = reader.read(&mut buf) => match read {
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
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac_m09_mobile_https_gateway_proxies_http_and_websocket_over_iroh() {
    let dir = tempfile::tempdir().expect("tempdir");
    let hub = HubServer::start(HubConfig::new(
        localhost_any_port(),
        "0.0.0.0:0".parse().unwrap(),
        dir.path().to_path_buf(),
    ))
    .await
    .expect("start hub");
    let api_addr = hub.api_addr();
    assert_eq!(hub.relay_url().host_str(), Some("127.0.0.1"));
    let public_host = SocketAddr::from(([127, 0, 0, 2], api_addr.port()));

    // 1. 未配置网关密码时，网关入口默认关闭（返回 403）。
    let (disabled_st, _) = http_json(api_addr, Method::GET, "/", None, None).await;
    assert_eq!(disabled_st, StatusCode::FORBIDDEN);

    // 配置网关访问密码。
    hub.store()
        .set_gateway_password("mobile-pass-2026")
        .expect("set gateway password");

    // 2. 内网设备入网并启动 IrohNodeListener（将 Hub 自身 NodeId 纳入白名单）。
    let join_token = hub
        .store()
        .create_token(Some("inner-linux".into()), Some(600))
        .expect("create token")
        .token;
    let inner_id = NodeIdentity::generate();
    let join_body = serde_json::to_vec(&JoinRequest {
        token: join_token,
        node_id: inner_id.node_id().to_string(),
        name: "inner-linux".into(),
        os: "linux".into(),
        arch: "x86_64".into(),
        version: "0.40.5".into(),
    })
    .unwrap();
    let (join_st, join_resp_bytes) =
        http_json_host(api_addr, public_host, Method::POST, "/hub/join", None, Some(join_body)).await;
    assert_eq!(join_st, StatusCode::OK);
    let join_resp: JoinResponse = serde_json::from_slice(&join_resp_bytes).unwrap();
    // 同一中继：Hub 从本地回环拨号，设备使用请求中不同的主机地址。
    let relay_url: RelayUrl = join_resp.relay_url.parse().unwrap();
    assert_eq!(relay_url.host_str(), Some("127.0.0.2"));
    assert_eq!(relay_url.port(), Some(hub.relay_addr().port()));
    for path in ["/hub/peers", "/hub/status"] {
        let (st, bytes) = http_json_host(
            api_addr, public_host, Method::GET, path, Some(&join_resp.credential), None,
        ).await;
        assert_eq!(st, StatusCode::OK);
        let data: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(data["relay_url"], join_resp.relay_url);
        if path == "/hub/peers" {
            assert_eq!(data["peers"][0]["relay_url"], join_resp.relay_url);
        }
    }
    let hub_node_id = join_resp
        .hub_node_id
        .expect("join should return hub_node_id")
        .parse()
        .expect("valid hub_node_id");
    assert_eq!(hub_node_id, hub.hub_node_id());

    let inner_ep = MeshEndpoint::bind(
        MeshEndpointConfig::new(inner_id.clone())
            .with_relay_url(Some(relay_url))
            .with_relay_only(true),
    )
    .await
    .expect("bind inner endpoint");
    tokio::time::timeout(Duration::from_secs(10), inner_ep.endpoint().online())
        .await
        .expect("inner ep online on relay");

    let listener = IrohNodeListener::new(
        inner_ep.endpoint().clone(),
        PeerAllowlist::from_iter([hub_node_id]),
    );
    let inner_task = tokio::spawn(async move {
        if let Ok(Some(accepted)) = listener.accept().await {
            run_tunnel_to_mock_remote_sock(accepted.into_link()).await;
        }
    });

    let device_prefix = format!("/d/{}", inner_id.node_id());

    // 3. 未登录访问设备反代路径必须返回 401。
    let (unauth_st, _) = http_json(
        api_addr,
        Method::POST,
        &format!("{device_prefix}/__berth/invoke/ping"),
        None,
        None,
    )
    .await;
    assert_eq!(unauth_st, StatusCode::UNAUTHORIZED);
    // 未登录打开设备页面跳登录页（与根路径一致），而不是给一段 JSON。
    let (unauth_page_st, _) =
        http_json(api_addr, Method::GET, &format!("{device_prefix}/"), None, None).await;
    assert_eq!(unauth_page_st, StatusCode::FOUND);

    // 4. 登录获取 HttpOnly Cookie。
    let stream = TcpStream::connect(api_addr).await.unwrap();
    let (mut sender, conn) = http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let login_req = hyper::Request::builder()
        .method(Method::POST)
        .uri("/hub/login")
        .header("host", api_addr.to_string())
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(
            serde_json::to_vec(&json!({ "password": "mobile-pass-2026" })).unwrap(),
        )))
        .unwrap();
    let login_resp = sender.send_request(login_req).await.unwrap();
    assert_eq!(login_resp.status(), StatusCode::OK);
    let set_cookie = login_resp
        .headers()
        .get("set-cookie")
        .expect("set-cookie header")
        .to_str()
        .unwrap()
        .to_owned();
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Lax"));
    let cookie_kv = set_cookie.split(';').next().unwrap().to_owned();

    // 5. 凭 Cookie 访问 `/hub` 看到已入网设备链接；未选设备前访问 `/workspace` 重定向 `/hub`、访问 `/__berth/invoke/ping` 返回 400。
    let hub_page_req = hyper::Request::builder()
        .method(Method::GET)
        .uri("/hub")
        .header("host", api_addr.to_string())
        .header("cookie", &cookie_kv)
        .body(Full::new(Bytes::new()))
        .unwrap();
    let hub_page_resp = sender.send_request(hub_page_req).await.unwrap();
    assert_eq!(hub_page_resp.status(), StatusCode::OK);
    let index_html = String::from_utf8(
        hub_page_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec(),
    )
    .unwrap();
    assert!(index_html.contains(&format!("{device_prefix}/")));
    assert!(index_html.contains("inner-linux"));

    let no_dev_ws_req = hyper::Request::builder()
        .method(Method::GET)
        .uri("/workspace")
        .header("host", api_addr.to_string())
        .header("cookie", &cookie_kv)
        .body(Full::new(Bytes::new()))
        .unwrap();
    let no_dev_ws_resp = sender.send_request(no_dev_ws_req).await.unwrap();
    assert_eq!(no_dev_ws_resp.status(), StatusCode::FOUND);
    assert_eq!(
        no_dev_ws_resp
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok()),
        Some("/hub")
    );
    let _ = no_dev_ws_resp.into_body().collect().await;

    let no_dev_api_req = hyper::Request::builder()
        .method(Method::POST)
        .uri("/__berth/invoke/ping")
        .header("host", api_addr.to_string())
        .header("cookie", &cookie_kv)
        .body(Full::new(Bytes::new()))
        .unwrap();
    let no_dev_api_resp = sender.send_request(no_dev_api_req).await.unwrap();
    assert_eq!(no_dev_api_resp.status(), StatusCode::BAD_REQUEST);
    let _ = no_dev_api_resp.into_body().collect().await;

    // 6. 模拟手机点击 `/d/<node_id>/` → 种下 `berth_hub_device` Cookie 并 302 重定向到 `/workspace`。
    let select_req = hyper::Request::builder()
        .method(Method::GET)
        .uri(format!("{device_prefix}/"))
        .header("host", api_addr.to_string())
        .header("cookie", &cookie_kv)
        .body(Full::new(Bytes::new()))
        .unwrap();
    let select_resp = sender.send_request(select_req).await.unwrap();
    assert_eq!(select_resp.status(), StatusCode::FOUND);
    assert_eq!(
        select_resp
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok()),
        Some("/workspace")
    );
    let device_set_cookie = select_resp
        .headers()
        .get("set-cookie")
        .expect("berth_hub_device set-cookie")
        .to_str()
        .unwrap()
        .to_owned();
    let _ = select_resp.into_body().collect().await;
    assert!(device_set_cookie.contains("berth_hub_device="));
    assert!(device_set_cookie.contains("HttpOnly"));
    let device_cookie_kv = device_set_cookie.split(';').next().unwrap().to_owned();
    let combined_cookies = format!("{cookie_kv}; {device_cookie_kv}");

    // 7. 凭组合 Cookie 直接请求根路径 `/workspace`、`/_next/static/app.js` 与 `POST /__berth/invoke/ping`（前端零改动）。
    let ws_page_req = hyper::Request::builder()
        .method(Method::GET)
        .uri("/workspace")
        .header("host", api_addr.to_string())
        .header("cookie", &combined_cookies)
        .body(Full::new(Bytes::new()))
        .unwrap();
    let ws_page_resp = sender.send_request(ws_page_req).await.unwrap();
    assert_eq!(ws_page_resp.status(), StatusCode::OK);
    let ws_page_body = String::from_utf8(
        ws_page_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec(),
    )
    .unwrap();
    assert!(ws_page_body.contains("berth-workspace-ok"));

    let next_asset_req = hyper::Request::builder()
        .method(Method::GET)
        .uri("/_next/static/app.js")
        .header("host", api_addr.to_string())
        .header("cookie", &combined_cookies)
        .body(Full::new(Bytes::new()))
        .unwrap();
    let next_asset_resp = sender.send_request(next_asset_req).await.unwrap();
    assert_eq!(next_asset_resp.status(), StatusCode::OK);
    let next_asset_body = String::from_utf8(
        next_asset_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec(),
    )
    .unwrap();
    assert_eq!(next_asset_body, "console.log('berth-next-chunk');");

    let root_invoke_req = hyper::Request::builder()
        .method(Method::POST)
        .uri("/__berth/invoke/ping")
        .header("host", api_addr.to_string())
        .header("cookie", &combined_cookies)
        .body(Full::new(Bytes::new()))
        .unwrap();
    let root_invoke_resp = sender.send_request(root_invoke_req).await.unwrap();
    assert_eq!(root_invoke_resp.status(), StatusCode::OK);
    let invoke_json: serde_json::Value = serde_json::from_slice(
        &root_invoke_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(invoke_json["ok"], true);
    assert_eq!(invoke_json["device"], "inner-linux");
    assert_eq!(invoke_json["cmd"], "ping");

    // 兼容既有 `/d/<node_id>/<subpath>` 直接反代。
    let direct_invoke_req = hyper::Request::builder()
        .method(Method::POST)
        .uri(format!("{device_prefix}/__berth/invoke/ping"))
        .header("host", api_addr.to_string())
        .header("cookie", &cookie_kv)
        .body(Full::new(Bytes::new()))
        .unwrap();
    let direct_invoke_resp = sender.send_request(direct_invoke_req).await.unwrap();
    assert_eq!(direct_invoke_resp.status(), StatusCode::OK);
    let _ = direct_invoke_resp.into_body().collect().await;

    // 8. 凭组合 Cookie 直接对根路径 `/__berth/term` 发起 WebSocket Upgrade，穿过 iroh 双向收发终端字节流。
    let mut ws_tcp = TcpStream::connect(api_addr).await.unwrap();
    let ws_upgrade_req = format!(
        "GET /__berth/term HTTP/1.1\r\nHost: {api_addr}\r\nCookie: {combined_cookies}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    ws_tcp.write_all(ws_upgrade_req.as_bytes()).await.unwrap();
    ws_tcp.flush().await.unwrap();

    let mut ws_resp_buf = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        let n = tokio::time::timeout(Duration::from_secs(5), ws_tcp.read(&mut chunk))
            .await
            .expect("ws 101 timeout")
            .expect("ws read");
        assert!(n > 0);
        ws_resp_buf.extend_from_slice(&chunk[..n]);
        if ws_resp_buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let ws_head = String::from_utf8_lossy(&ws_resp_buf);
    assert!(
        ws_head.starts_with("HTTP/1.1 101 Switching Protocols"),
        "expected 101, got: {ws_head}"
    );

    ws_tcp.write_all(b"ls -la\n").await.unwrap();
    ws_tcp.flush().await.unwrap();
    let mut echo_buf = [0u8; 64];
    let echo_n = tokio::time::timeout(Duration::from_secs(5), ws_tcp.read(&mut echo_buf))
        .await
        .expect("ws echo timeout")
        .expect("ws echo read");
    assert_eq!(&echo_buf[..echo_n], b"term:ls -la\n");

    drop(ws_tcp);
    inner_ep.close().await;
    let _ = tokio::time::timeout(Duration::from_secs(5), inner_task).await;
    hub.shutdown().await.expect("shutdown hub");
}

/// 对端进程：独立运行时里的端点，接受全部连接并一直持有；丢弃运行时等同进程直接退出。
struct PeerProcess {
    runtime: tokio::runtime::Runtime,
    endpoint: MeshEndpoint,
}

impl PeerProcess {
    fn start(identity: NodeIdentity, relay_url: RelayUrl) -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let endpoint = runtime.block_on(async {
            let endpoint = MeshEndpoint::bind(
                MeshEndpointConfig::new(identity).with_relay_url(Some(relay_url)),
            )
            .await
            .expect("bind peer");
            tokio::time::timeout(Duration::from_secs(10), endpoint.endpoint().online())
                .await
                .expect("peer online");
            endpoint
        });
        let accepting = endpoint.endpoint().clone();
        runtime.spawn(async move {
            while let Some(incoming) = accepting.accept().await {
                tokio::spawn(async move {
                    if let Ok(conn) = incoming.await {
                        let _streams = conn.accept_bi().await;
                        conn.closed().await;
                    }
                });
            }
        });
        Self { runtime, endpoint }
    }

    fn exit(self, notify: bool) {
        if notify {
            self.runtime.block_on(self.endpoint.close());
        }
        self.runtime.shutdown_background();
    }
}

async fn reconnect_after_peer_restart(notify: bool) -> Duration {
    let dir = tempfile::tempdir().expect("tempdir");
    let hub = HubServer::start(HubConfig::new(
        localhost_any_port(),
        localhost_any_port(),
        dir.path().to_path_buf(),
    ))
    .await
    .expect("start hub");
    let relay_url: RelayUrl = hub.relay_url().clone();
    let created = hub
        .store()
        .create_token(Some("restart-test".into()), None)
        .expect("create token");
    let (id_a, id_b) = (NodeIdentity::generate(), NodeIdentity::generate());
    for (id, name) in [(&id_a, "node-a"), (&id_b, "node-b")] {
        let join = serde_json::to_vec(&JoinRequest {
            token: created.token.clone(),
            node_id: id.node_id().to_string(),
            name: name.into(),
            os: "linux".into(),
            arch: "x86_64".into(),
            version: "0.40.5".into(),
        })
        .unwrap();
        let (st, _) = http_json(hub.api_addr(), Method::POST, "/hub/join", None, Some(join)).await;
        assert_eq!(st, StatusCode::OK);
    }
    let start_peer = |identity: NodeIdentity, relay: RelayUrl| async move {
        tokio::task::spawn_blocking(move || PeerProcess::start(identity, relay))
            .await
            .unwrap()
    };

    let ep_a =
        MeshEndpoint::bind(MeshEndpointConfig::new(id_a).with_relay_url(Some(relay_url.clone())))
            .await
            .expect("bind ep A");
    let peer = start_peer(id_b.clone(), relay_url.clone()).await;
    let mut connect = iroh_connector_with_relay(
        ep_a.endpoint().clone(),
        id_b.node_id(),
        Some(relay_url.clone()),
    );

    // 同一对设备之间常有不止一条连接（双向各一条、命令借用的连接）。
    let link = connect().await.expect("first link");
    let _other = connect().await.expect("second link");
    tokio::time::timeout(Duration::from_secs(10), async {
        while link.mesh_path.as_ref().and_then(|path| path())
            != Some(berth_node::client::MeshPath::Direct)
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("upgrade to direct path");

    tokio::task::spawn_blocking(move || peer.exit(notify))
        .await
        .unwrap();
    let restarted = start_peer(id_b, relay_url).await;
    drop(link);

    let started = Instant::now();
    tokio::time::timeout(Duration::from_secs(60), async {
        while tokio::time::timeout(Duration::from_secs(20), connect())
            .await
            .is_err()
        {}
    })
    .await
    .expect("reconnect");
    let elapsed = started.elapsed();
    tokio::task::spawn_blocking(move || restarted.exit(true))
        .await
        .unwrap();
    ep_a.close().await;
    hub.shutdown().await.expect("shutdown hub");
    elapsed
}

/// 对端正常退出会通知（宿主退出前关闭端点）：重启后立刻连回来。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reconnects_at_once_when_the_peer_restarts_and_said_goodbye() {
    let elapsed = reconnect_after_peer_restart(true).await;
    assert!(elapsed < Duration::from_secs(3), "{elapsed:?}");
}

/// 对端没来得及通知就没了（崩溃、断电），另一条旧连接还挂着：不能等它 30 秒超时。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reconnects_soon_when_the_peer_vanished_with_another_connection_open() {
    let elapsed = reconnect_after_peer_restart(false).await;
    println!("silent restart: {elapsed:?}");
    assert!(elapsed < Duration::from_secs(12), "{elapsed:?}");
}
