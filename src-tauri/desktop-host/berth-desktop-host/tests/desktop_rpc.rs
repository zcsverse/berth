//! `DesktopRPC` 端到端集成测试：
//! 验证 401 鉴权拒绝与凭证隔离、Electron Main 建连、Rust -> Main 双向调用往返、
//! 超时有界失败与 cancel 帧下发、以及 Main 断连立即以 `UNAVAILABLE` 失败。

use std::time::{Duration, Instant};

use berth_core::remote::{BrowserStreamControl, DesktopRpcCaller, DesktopRpcErrorCode};
use berth_desktop_host::start_local_desktop_core;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::Message;

async fn connect_desktop_rpc(
    port: u16,
    bearer_token: Option<&str>,
) -> Result<
    tokio_tungstenite::WebSocketStream<TcpStream>,
    tokio_tungstenite::tungstenite::Error,
> {
    let url = format!("ws://127.0.0.1:{port}/__berth/desktop-rpc");
    let mut request = url.into_client_request().expect("valid ws url");
    if let Some(token) = bearer_token {
        request.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {token}")).expect("auth header"),
        );
    }
    let stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("tcp connect");
    let (ws, _) = tokio_tungstenite::client_async(request, stream).await?;
    Ok(ws)
}

type RpcSocket = tokio_tungstenite::WebSocketStream<TcpStream>;

async fn next_request(ws: &mut RpcSocket) -> Value {
    let frame = tokio::time::timeout(Duration::from_secs(1), ws.next())
        .await
        .expect("receive request")
        .expect("ws stream open")
        .expect("ws frame");
    serde_json::from_str(frame.to_text().expect("text frame")).expect("json")
}

async fn reply_ok(ws: &mut RpcSocket, request: &Value) {
    let response = json!({ "type": "response", "id": request["id"], "ok": true, "result": {} });
    ws.send(Message::Text(response.to_string().into()))
        .await
        .expect("send response");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn desktop_rpc_auth_roundtrip_timeout_and_disconnect() {
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let berth_home = temp.path().join("home");
    let static_dir = temp.path().join("out");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&berth_home).unwrap();
    std::fs::create_dir_all(&static_dir).unwrap();
    std::fs::write(static_dir.join("index.html"), "<html>ok</html>").unwrap();

    // 隔离测试环境，避免影响本机真实数据与 control socket。
    std::env::set_var("BERTH_HOME", &berth_home);
    std::env::set_var("BERTH_DATA_DIR", &data_dir);
    #[cfg(unix)]
    std::env::set_var("BERTH_GUI_ENDPOINT", data_dir.join("gui.sock"));

    berth_core::rt::set_handle(tokio::runtime::Handle::current());
    let (_core, mut handle) = start_local_desktop_core(data_dir, static_dir)
        .await
        .expect("start local desktop core");

    assert_eq!(handle.rpc_token.len(), 64);
    assert_ne!(handle.rpc_token, handle.bootstrap_token);

    let rpc = handle.desktop_rpc.clone();

    // 1. Main 未连接时，RPC 调用必须立即以 UNAVAILABLE 失败（无悬挂 Future）。
    let started = Instant::now();
    let err = rpc
        .window_is_visible(DesktopRpcCaller::Cli, Some(5_000))
        .await
        .expect_err("should fail when main is not connected");
    assert_eq!(err.code, DesktopRpcErrorCode::Unavailable);
    assert!(
        started.elapsed() < Duration::from_millis(200),
        "unconnected call should fail immediately, took {:?}",
        started.elapsed()
    );

    // 2. 未携带凭证、错误凭证、或错用 bootstrapToken 均必须返回 401。
    let expect_401 = |res: Result<_, tokio_tungstenite::tungstenite::Error>| match res {
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => {
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        }
        Ok(_) => panic!("expected 401 rejection, but websocket upgraded"),
        Err(other) => panic!("expected 401 HTTP error, got: {other}"),
    };
    expect_401(connect_desktop_rpc(handle.port, None).await);
    expect_401(connect_desktop_rpc(handle.port, Some("wrong-token")).await);
    expect_401(connect_desktop_rpc(handle.port, Some(&handle.bootstrap_token)).await);

    // 3. 携带有效 rpcToken 建连成功。
    let mut ws = connect_desktop_rpc(handle.port, Some(&handle.rpc_token))
        .await
        .expect("authorized desktop-rpc websocket");

    // 等待宿主注册连接完成。
    let wait_deadline = Instant::now() + Duration::from_secs(1);
    while !rpc.is_connected() {
        assert!(Instant::now() < wait_deadline, "rpc hub did not register connection");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    // 4. Rust 发起 window.isVisible 往返成功，并校验契约字段。
    let rpc_vis = rpc.clone();
    let vis_task = tokio::spawn(async move {
        rpc_vis
            .window_is_visible(DesktopRpcCaller::Cli, Some(2_000))
            .await
    });

    let frame = tokio::time::timeout(Duration::from_secs(1), ws.next())
        .await
        .expect("receive window.isVisible request")
        .expect("ws stream open")
        .expect("ws frame");
    let req: Value = serde_json::from_str(frame.to_text().expect("text frame")).expect("json");
    assert_eq!(req["type"], "request");
    assert_eq!(req["caller"], "cli");
    assert_eq!(req["method"], "window.isVisible");
    assert!(req["params"].is_object());
    assert_eq!(req["timeoutMs"], 2_000);
    let req_id = req["id"].as_str().expect("request id").to_owned();

    ws.send(Message::Text(
        json!({
            "type": "response",
            "id": req_id,
            "ok": true,
            "result": true,
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("send window.isVisible response");

    let visible = vis_task
        .await
        .expect("join vis task")
        .expect("window.isVisible ok");
    assert!(visible);

    // 5. Rust 发起 browser.action 往返成功。
    let rpc_browser = rpc.clone();
    let browser_task = tokio::spawn(async move {
        rpc_browser
            .browser_action(
                DesktopRpcCaller::Cli,
                json!({ "action": "open", "url": "https://example.com" }),
                Some(2_000),
            )
            .await
    });

    let frame = tokio::time::timeout(Duration::from_secs(1), ws.next())
        .await
        .expect("receive browser.action request")
        .expect("ws stream open")
        .expect("ws frame");
    let req: Value = serde_json::from_str(frame.to_text().expect("text frame")).expect("json");
    assert_eq!(req["type"], "request");
    assert_eq!(req["caller"], "cli");
    assert_eq!(req["method"], "browser.action");
    assert_eq!(req["params"]["action"], "open");
    assert_eq!(req["params"]["url"], "https://example.com");
    let browser_req_id = req["id"].as_str().expect("browser req id").to_owned();

    ws.send(Message::Text(
        json!({
            "type": "response",
            "id": browser_req_id,
            "ok": true,
            "result": { "tabId": "tab-1", "ok": true },
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("send browser.action response");

    let browser_result = browser_task
        .await
        .expect("join browser task")
        .expect("browser.action ok");
    assert_eq!(browser_result["tabId"], "tab-1");

    // 6. 超时有界失败，且宿主必须向 Main 下发 cancel 帧。
    let timeout_started = Instant::now();
    let rpc_timeout = rpc.clone();
    let timeout_task = tokio::spawn(async move {
        rpc_timeout
            .window_show(DesktopRpcCaller::Remote, Some(120))
            .await
    });

    let frame = tokio::time::timeout(Duration::from_secs(1), ws.next())
        .await
        .expect("receive window.show request")
        .expect("ws stream open")
        .expect("ws frame");
    let req: Value = serde_json::from_str(frame.to_text().expect("text frame")).expect("json");
    assert_eq!(req["method"], "window.show");
    assert_eq!(req["caller"], "remote");
    let timed_out_id = req["id"].as_str().expect("timed out id").to_owned();

    let timeout_err = timeout_task
        .await
        .expect("join timeout task")
        .expect_err("should time out");
    assert_eq!(timeout_err.code, DesktopRpcErrorCode::Timeout);
    assert!(
        timeout_started.elapsed() < Duration::from_millis(800),
        "timeout should be bounded, took {:?}",
        timeout_started.elapsed()
    );

    let cancel_frame = tokio::time::timeout(Duration::from_secs(1), ws.next())
        .await
        .expect("receive cancel frame")
        .expect("ws stream open")
        .expect("ws frame");
    let cancel_json: Value =
        serde_json::from_str(cancel_frame.to_text().expect("cancel text")).expect("json");
    assert_eq!(cancel_json["type"], "cancel");
    assert_eq!(cancel_json["id"], timed_out_id);

    // 远程投屏：上一条输入有了回执才发下一条（按下/抬起、连续打字不能乱序）。
    let stream = rpc
        .start_browser_stream("tab-1".into(), None, 800.0, 600.0, 1.0)
        .expect("stream session");
    let start = next_request(&mut ws).await;
    assert_eq!(start["method"], "browser.streamStart");
    reply_ok(&mut ws, &start).await;
    for text in ["a", "b"] {
        stream
            .control
            .send(BrowserStreamControl::InsertText { text: text.into() })
            .expect("send control");
    }
    let first = next_request(&mut ws).await;
    assert_eq!(first["params"]["control"]["text"], "a");
    assert!(
        tokio::time::timeout(Duration::from_millis(200), ws.next()).await.is_err(),
        "second control must wait for the first reply"
    );
    reply_ok(&mut ws, &first).await;
    let second = next_request(&mut ws).await;
    assert_eq!(second["params"]["control"]["text"], "b");
    reply_ok(&mut ws, &second).await;
    // 网页端断开后停掉投屏
    drop(stream);
    let stop = next_request(&mut ws).await;
    assert_eq!(stop["method"], "browser.streamStop");
    reply_ok(&mut ws, &stop).await;

    // 浏览器动作不套用通用的 5s：要比动作自己的时限（默认 10s）长。
    for (params, expected) in [
        (json!({ "action": "open" }), 19_000),
        (json!({ "action": "open", "payload": { "timeoutMs": 20_000 } }), 29_000),
        (json!({ "action": "open", "timeoutMs": 99_000 }), 39_000),
    ] {
        let rpc_browser = rpc.clone();
        let call = tokio::spawn(async move {
            rpc_browser.browser_action(DesktopRpcCaller::Cli, params, None).await
        });
        let request = next_request(&mut ws).await;
        assert_eq!(request["timeoutMs"], expected);
        reply_ok(&mut ws, &request).await;
        call.await.unwrap().unwrap();
    }

    // 7. Main 断连时，在途请求必须立即以 UNAVAILABLE 失败（绝不等 5s 超时）。
    let rpc_inflight = rpc.clone();
    let inflight_started = Instant::now();
    let inflight_task = tokio::spawn(async move {
        rpc_inflight
            .browser_action(
                DesktopRpcCaller::Plugin,
                json!({ "action": "snapshot" }),
                Some(5_000),
            )
            .await
    });

    let _inflight_req = tokio::time::timeout(Duration::from_secs(1), ws.next())
        .await
        .expect("receive inflight request")
        .expect("ws stream open")
        .expect("ws frame");

    // 模拟 Electron Main 突然断连。
    let _ = ws.close(None).await;
    drop(ws);

    let inflight_err = inflight_task
        .await
        .expect("join inflight task")
        .expect_err("inflight call should fail on disconnect");
    assert_eq!(inflight_err.code, DesktopRpcErrorCode::Unavailable);
    assert!(
        inflight_started.elapsed() < Duration::from_millis(1_000),
        "inflight call should fail immediately on disconnect, took {:?}",
        inflight_started.elapsed()
    );

    // 断连后新建调用同样立即返回 UNAVAILABLE。
    let post_disconnect_err = rpc
        .desktop_open_url(DesktopRpcCaller::Main, "https://example.com", Some(5_000))
        .await
        .expect_err("post-disconnect call should fail");
    assert_eq!(post_disconnect_err.code, DesktopRpcErrorCode::Unavailable);

    handle.shutdown();
}
