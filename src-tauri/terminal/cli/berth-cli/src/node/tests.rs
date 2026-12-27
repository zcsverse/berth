//! 节点服务端到端：真实 Unix socket 上握手、请求回复、断线续传、版本不一致拒绝。

use std::time::Duration;

use berth_node::api::{self, Reply, Request};
use berth_node::{Decoder, Event, Frame, Outgoing, Priority, Session, SessionId, PROTOCOL_VERSION};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

use super::{serve_at, Ctx, Executable};

/// 节点会读（必要时升级）数据库：测试一律指向进程内唯一的空数据目录，绝不碰本机真实的库
/// （Agent 终端里 `BERTH_DATA_DIR` 常指向正式版数据）。
fn isolate_data() {
    static DATA: std::sync::OnceLock<tempfile::TempDir> = std::sync::OnceLock::new();
    let dir = DATA.get_or_init(|| tempfile::tempdir().unwrap());
    std::env::set_var(berth_project_core::instance::DATA_DIR_ENV, dir.path());
    std::env::remove_var(berth_project_core::instance::DATA_FILE_ENV);
}

async fn start() -> (tempfile::TempDir, std::path::PathBuf) {
    isolate_data();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("node.sock");
    let ctx = Ctx::new(dir.path());
    let serve_path = path.clone();
    tokio::spawn(async move { serve_at(&serve_path, ctx, Duration::from_secs(60), None, None).await });
    for _ in 0..100 {
        if UnixStream::connect(&path).await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    (dir, path)
}

#[tokio::test]
async fn replaced_executable_stops_active_server_and_allows_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("node.sock");
    let exe = dir.path().join("berth");
    let replacement = dir.path().join("berth-new");
    std::fs::write(&exe, b"old").unwrap();
    let executable = Executable::new(exe.clone()).unwrap();
    let server_path = path.clone();
    let probe_dir = dir.path().to_path_buf();
    let server = tokio::spawn(async move {
        serve_at(
            &server_path,
            Ctx::new(&probe_dir),
            Duration::from_secs(60),
            Some(executable),
            None,
        )
        .await
    });
    let mut stream = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(stream) = UnixStream::connect(&path).await {
                break stream;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let hello = Frame::Hello {
        version: PROTOCOL_VERSION,
        session: SessionId([11; 16]),
        recv_seq: 0,
    };
    stream.write_all(&hello.encode()).await.unwrap();
    let mut buf = [0; 4096];
    assert!(stream.read(&mut buf).await.unwrap() > 0);

    std::fs::write(&replacement, b"new").unwrap();
    std::fs::rename(replacement, exe).unwrap();
    tokio::time::timeout(Duration::from_secs(7), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(!path.exists());
    let server_path = path.clone();
    let probe_dir = dir.path().to_path_buf();
    let restarted = tokio::spawn(async move {
        serve_at(
            &server_path,
            Ctx::new(&probe_dir),
            Duration::from_secs(60),
            None,
            None,
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if UnixStream::connect(&path).await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    restarted.abort();
}

struct Conn {
    stream: UnixStream,
    decoder: Decoder,
}

async fn open(path: &std::path::Path) -> Conn {
    Conn {
        stream: UnixStream::connect(path).await.unwrap(),
        decoder: Decoder::awaiting_handshake(),
    }
}

/// 把会话要发的帧写出，读到 `want` 个事件为止。
async fn exchange(conn: &mut Conn, session: &mut Session, want: usize) -> Vec<Event> {
    let Conn { stream, decoder } = conn;
    let mut events = Vec::new();
    let mut buf = vec![0; 64 * 1024];
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            while let Some(bytes) = session.poll_transmit(std::time::Instant::now()) {
                stream.write_all(&bytes).await.unwrap();
            }
            while let Some(event) = session.poll_event() {
                events.push(event);
            }
            if events.len() >= want {
                return;
            }
            let n = stream.read(&mut buf).await.unwrap();
            assert!(n > 0, "node closed the stream");
            decoder.push(&buf[..n]);
            while let Some(frame) = decoder.next_frame().unwrap() {
                session.handle(std::time::Instant::now(), frame).unwrap();
            }
        }
    })
    .await
    .expect("node answered in time");
    events
}

fn dirs_request(id: u64) -> Outgoing {
    Outgoing::request(
        id,
        Priority::Normal,
        api::encode(&Request::Dirs { path: None }, &[]),
    )
}

fn stats_request(id: u64) -> Outgoing {
    Outgoing::request(id, Priority::Normal, api::encode(&Request::Stats, &[]))
}

fn reply_of(event: &Event) -> Option<(u64, Reply)> {
    match event {
        Event::Message(message) if message.reply => Some((
            message.id,
            api::decode::<Reply>(&message.payload).unwrap().0,
        )),
        _ => None,
    }
}

#[tokio::test]
async fn node_answers_stats() {
    let (_dir, path) = start().await;
    let mut session = Session::client(SessionId([9; 16]));
    let mut conn = open(&path).await;
    session.connect();
    session.send(stats_request(1));
    let events = exchange(&mut conn, &mut session, 2).await;
    assert_eq!(events[0], Event::Connected { resumed: false });
    let (id, reply) = reply_of(&events[1]).unwrap();
    assert_eq!(id, 1);
    let Reply::Ok(value) = reply else {
        panic!("stats failed: {reply:?}")
    };
    assert!(value["cpu"]["cores"].as_u64().unwrap() > 0);
    assert!(value["memory"]["total"].as_u64().unwrap() > 0);
    assert!(value["at"].is_number());
    assert!(value["net"]["rx"].is_number());
}

#[tokio::test]
async fn node_answers_and_resumes_after_the_connection_drops() {
    let (_dir, path) = start().await;
    let mut session = Session::client(SessionId([7; 16]));

    let mut conn = open(&path).await;
    session.connect();
    session.send(dirs_request(1));
    let events = exchange(&mut conn, &mut session, 2).await;
    assert_eq!(events[0], Event::Connected { resumed: false });
    let (id, reply) = reply_of(&events[1]).unwrap();
    assert_eq!(id, 1);
    let Reply::Ok(value) = reply else {
        panic!("dirs failed: {reply:?}")
    };
    assert!(value["dirs"].is_array());

    // 请求发出后连接立刻断掉：回复留在节点的会话里，换一条连接续上后恰好收到一次。
    session.send(dirs_request(2));
    while let Some(bytes) = session.poll_transmit(std::time::Instant::now()) {
        conn.stream.write_all(&bytes).await.unwrap();
    }
    drop(conn);
    session.disconnected();
    tokio::time::sleep(Duration::from_millis(200)).await;

    let mut conn = open(&path).await;
    session.connect();
    let events = exchange(&mut conn, &mut session, 2).await;
    assert_eq!(events[0], Event::Connected { resumed: true });
    assert_eq!(reply_of(&events[1]).map(|(id, _)| id), Some(2));
    // 没有多余的重复回复。
    tokio::time::sleep(Duration::from_millis(200)).await;
    session.send(dirs_request(3));
    let events = exchange(&mut conn, &mut session, 1).await;
    assert_eq!(reply_of(&events[0]).map(|(id, _)| id), Some(3));
    assert_eq!(session.stats().duplicate_frames, 0);
}

#[tokio::test]
async fn node_keeps_receiving_bytes_but_closes_silent_connections() {
    let (_dir, path) = start().await;
    let mut session = Session::client(SessionId([10; 16]));
    let mut conn = open(&path).await;
    session.connect();
    assert_eq!(
        exchange(&mut conn, &mut session, 1).await[0],
        Event::Connected { resumed: false }
    );

    // 不完整的帧也代表连接仍有数据，不能按整帧耗时误判断线。
    let ping = Frame::Ping { token: 42 }.encode();
    tokio::time::sleep(Duration::from_secs(20)).await;
    conn.stream.write_all(&ping[..1]).await.unwrap();
    tokio::time::sleep(Duration::from_secs(15)).await;
    conn.stream.write_all(&ping[1..]).await.unwrap();
    let mut buf = [0; 4096];
    let n = tokio::time::timeout(Duration::from_secs(5), conn.stream.read(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert!(n > 0, "connection closed while receiving a frame");
    conn.decoder.push(&buf[..n]);
    assert!(matches!(
        conn.decoder.next_frame().unwrap(),
        Some(Frame::Pong { token: 42 })
    ));

    // 完全静默后，服务端关闭连接，而不是永久保留中继进程。
    let n = tokio::time::timeout(Duration::from_secs(35), conn.stream.read(&mut buf))
        .await
        .expect("silent connection was not closed")
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
async fn node_reports_errors_and_rejects_other_protocol_versions() {
    let (_dir, path) = start().await;
    let mut session = Session::client(SessionId([8; 16]));
    let mut conn = open(&path).await;
    session.connect();
    // 项目外的路径不给读。
    let read = Request::PutBegin {
        path: "/etc/passwd".into(),
        size: 1,
        sha256: "0".repeat(64),
    };
    session.send(Outgoing::request(
        1,
        Priority::Normal,
        api::encode(&read, &[]),
    ));
    let events = exchange(&mut conn, &mut session, 2).await;
    let (_, reply) = reply_of(&events[1]).unwrap();
    assert!(
        matches!(&reply, Reply::Err(error) if error.kind == "forbidden"),
        "{reply:?}"
    );
    let get = Request::GetBegin {
        path: "/etc/passwd".into(),
    };
    session.send(Outgoing::request(
        2,
        Priority::Normal,
        api::encode(&get, &[]),
    ));
    let events = exchange(&mut conn, &mut session, 1).await;
    let (_, reply) = reply_of(&events[0]).unwrap();
    assert!(
        matches!(&reply, Reply::Err(error) if error.kind == "forbidden"),
        "{reply:?}"
    );

    let mut stream = UnixStream::connect(&path).await.unwrap();
    let hello = Frame::Hello {
        version: PROTOCOL_VERSION + 1,
        session: SessionId([9; 16]),
        recv_seq: 0,
    };
    stream.write_all(&hello.encode()).await.unwrap();
    let mut decoder = Decoder::awaiting_handshake();
    let mut buf = vec![0; 4096];
    let frame = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(frame) = decoder.next_frame().unwrap() {
                return frame;
            }
            let n = stream.read(&mut buf).await.unwrap();
            assert!(n > 0, "closed without a reject");
            decoder.push(&buf[..n]);
        }
    })
    .await
    .unwrap();
    assert!(matches!(frame, Frame::Reject { .. }));
}

#[tokio::test]
async fn node_probe_sync_and_snapshot_roundtrip() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let accept_task = tokio::spawn(async move {
        loop {
            if listener.accept().await.is_err() {
                break;
            }
        }
    });

    let (_dir, path) = start().await;
    let mut session = Session::client(SessionId([12; 16]));
    let mut conn = open(&path).await;
    session.connect();

    let sync = Request::ProbeSync {
        config: berth_node::probe::ProbeRuntimeConfig {
            traffic: Some(berth_node::probe::TrafficQuotaConfig {
                limit_bytes: 1024 * 1024 * 1024,
                reset_day: 1,
                mode: berth_node::probe::TrafficMode::Both,
            }),
            monitors: vec![berth_node::probe::ProbeMonitorTarget {
                id: "m1".into(),
                name: "回环".into(),
                host: "127.0.0.1".into(),
                port,
                interval_secs: 10,
            }],
        },
    };
    session.send(Outgoing::request(
        1,
        Priority::Normal,
        api::encode(&sync, &[]),
    ));
    let events = exchange(&mut conn, &mut session, 2).await;
    let (_, reply) = reply_of(&events[1]).unwrap();
    assert!(matches!(reply, Reply::Ok(_)), "{reply:?}");

    tokio::time::sleep(Duration::from_millis(80)).await;

    session.send(Outgoing::request(
        2,
        Priority::Normal,
        api::encode(&Request::ProbeSnapshot, &[]),
    ));
    let events = exchange(&mut conn, &mut session, 1).await;
    let (_, reply) = reply_of(&events[0]).unwrap();
    match reply {
        Reply::Ok(value) => {
            let snap: berth_node::probe::ProbeSnapshot = serde_json::from_value(value).unwrap();
            assert!(snap.traffic.is_some());
            assert_eq!(snap.monitors.len(), 1);
            assert_eq!(snap.monitors[0].id, "m1");
            assert!(!snap.monitors[0].samples.is_empty());
        }
        other => panic!("预期返回探针快照，实际为 {other:?}"),
    }

    session.send(Outgoing::request(
        3,
        Priority::Normal,
        api::encode(&Request::ProbeHistory { hours: Some(24) }, &[]),
    ));
    let events = exchange(&mut conn, &mut session, 1).await;
    let (_, reply) = reply_of(&events[0]).unwrap();
    match reply {
        Reply::Ok(value) => {
            let hist: berth_node::probe::ProbeHistorySnapshot =
                serde_json::from_value(value).unwrap();
            assert_eq!(hist.hours, 24);
            assert_eq!(hist.monitors.len(), 1);
            assert_eq!(hist.monitors[0].id, "m1");
            assert!(hist.monitors[0].sample_count >= 1);
        }
        other => panic!("预期返回 24h 探针历史，实际为 {other:?}"),
    }
    accept_task.abort();
}

/// 兜底持有组网身份的节点退出（升级换了二进制、被停止）时要通知对端；
/// 不通知的话对端要等 30 秒超时，期间连不回来。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn exiting_node_closes_its_mesh_connections() {
    use berth_mesh::hub::{HubConfig, HubServer};
    use berth_mesh::{iroh_connector_with_relay, join_hub, MeshEndpoint, MeshEndpointConfig};

    // 测试里不拉起真实宿主。
    *super::HOST_LAUNCH_FAILED.lock().unwrap() = Some(std::time::Instant::now());
    let dir = tempfile::tempdir().unwrap();
    let (node_dir, peer_dir) = (dir.path().join("node"), dir.path().join("peer"));
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], 0));
    let hub = HubServer::start(HubConfig::new(addr, addr, dir.path().join("hub")))
        .await
        .unwrap();
    let token = hub.store().create_token(None, None).unwrap().token;
    let url = format!("http://{}", hub.api_addr());
    let (node, _) = join_hub(&node_dir, &url, &token, "node", "0.0.0").await.unwrap();
    let (peer, _) = join_hub(&peer_dir, &url, &token, "peer", "0.0.0").await.unwrap();

    let path = dir.path().join("node.sock");
    let exe = dir.path().join("berth");
    std::fs::write(&exe, b"old").unwrap();
    let executable = Executable::new(exe.clone()).unwrap();
    let server = {
        let (path, node_dir) = (path.clone(), node_dir.clone());
        tokio::spawn(async move {
            let ctx = Ctx::new(&node_dir);
            serve_at(&path, ctx, Duration::from_secs(60), Some(executable), Some(node_dir)).await
        })
    };

    let relay = Some(hub.relay_url().clone());
    let endpoint = MeshEndpoint::bind(MeshEndpointConfig::new(peer).with_relay_url(relay.clone()))
        .await
        .unwrap();
    let mut connect = iroh_connector_with_relay(endpoint.endpoint().clone(), node.node_id(), relay);
    let mut link = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if let Ok(link) = connect().await {
                break link;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let hello = Frame::Hello {
        version: PROTOCOL_VERSION,
        session: SessionId([12; 16]),
        recv_seq: 0,
    };
    link.writer.write_all(&hello.encode()).await.unwrap();
    link.writer.flush().await.unwrap();
    let mut buf = [0; 4096];
    assert!(link.reader.read(&mut buf).await.unwrap() > 0);

    std::fs::write(dir.path().join("berth-new"), b"new").unwrap();
    std::fs::rename(dir.path().join("berth-new"), exe).unwrap();
    tokio::time::timeout(Duration::from_secs(8), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while link.reader.read(&mut buf).await.is_ok_and(|read| read > 0) {}
    })
    .await
    .expect("peer must learn about the exit at once");
    endpoint.close().await;
}
