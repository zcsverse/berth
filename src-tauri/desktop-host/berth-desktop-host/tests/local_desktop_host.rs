use std::io::{self, BufRead};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use berth_desktop_host::{HandshakeInfo, DESKTOP_HOST_PROTOCOL_VERSION};

#[tokio::test]
async fn local_desktop_host_handshake_auth_and_stdin_eof_exit() {
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let berth_home = temp.path().join("home");
    let static_dir = temp.path().join("out");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&berth_home).unwrap();
    std::fs::create_dir_all(&static_dir).unwrap();
    std::fs::write(static_dir.join("index.html"), "<html><body>ok</body></html>").unwrap();

    let bin = env!("CARGO_BIN_EXE_berth-desktop-host");
    let mut child = Command::new(bin)
        .args([
            "--local-desktop",
            "--protocol-version",
            "1",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--berth-home",
            berth_home.to_str().unwrap(),
            "--static-dir",
            static_dir.to_str().unwrap(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn berth-desktop-host");

    let stdout = child.stdout.take().expect("stdout pipe");
    let mut reader = io::BufReader::new(stdout);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .expect("read handshake line from stdout");
    let handshake: HandshakeInfo =
        serde_json::from_str(line.trim()).expect("valid handshake json");
    assert_eq!(handshake.protocol, DESKTOP_HOST_PROTOCOL_VERSION);
    assert!(handshake.port > 0);
    assert_eq!(handshake.bootstrap_token.len(), 64);
    assert_eq!(handshake.rpc_token.len(), 64);
    assert_eq!(handshake.plugin_token.len(), 64);
    assert_ne!(handshake.bootstrap_token, handshake.rpc_token);
    assert_ne!(handshake.plugin_token, handshake.bootstrap_token);
    assert_ne!(handshake.plugin_token, handshake.rpc_token);
    assert!(handshake.rpc_token.chars().all(|c| c.is_ascii_hexdigit()));
    assert!(handshake.plugin_token.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(handshake.pid, child.id());
    // 日志目录由宿主下发，必须落在本次的数据目录下
    assert_eq!(
        std::path::Path::new(&handshake.logs_dir),
        data_dir.join("logs")
    );

    let base = format!("http://127.0.0.1:{}", handshake.port);
    let client = reqwest::Client::new();

    // 1. 未授权请求必须返回 401
    let unauth_ping = client
        .get(format!("{base}/__berth/ping"))
        .send()
        .await
        .expect("unauth ping");
    assert_eq!(unauth_ping.status(), reqwest::StatusCode::UNAUTHORIZED);

    let unauth_invoke = client
        .post(format!("{base}/__berth/invoke/get_home_directory"))
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .expect("unauth invoke");
    assert_eq!(unauth_invoke.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 2. 用一次性 bootstrapToken 兑换会话凭证
    let exchange_resp = client
        .post(format!("{base}/__berth/local-session"))
        .json(&serde_json::json!({
            "bootstrapToken": handshake.bootstrap_token,
        }))
        .send()
        .await
        .expect("exchange local session");
    assert_eq!(exchange_resp.status(), reqwest::StatusCode::OK);
    let session_body: serde_json::Value = exchange_resp.json().await.expect("session json");
    let session_token = session_body["sessionToken"]
        .as_str()
        .expect("sessionToken present")
        .to_owned();
    assert!(!session_token.is_empty());

    // 3. 重复使用同一 bootstrapToken 必须被拒绝（401）
    let replay_resp = client
        .post(format!("{base}/__berth/local-session"))
        .json(&serde_json::json!({
            "bootstrapToken": handshake.bootstrap_token,
        }))
        .send()
        .await
        .expect("replay bootstrap token");
    assert_eq!(replay_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 4. 携带会话凭证访问 /__berth/ping 与核心命令均应成功
    let authed_ping = client
        .get(format!("{base}/__berth/ping"))
        .header("authorization", format!("Bearer {session_token}"))
        .send()
        .await
        .expect("authed ping");
    assert_eq!(authed_ping.status(), reqwest::StatusCode::NO_CONTENT);

    let authed_invoke = client
        .post(format!("{base}/__berth/invoke/get_home_directory"))
        .header("authorization", format!("Bearer {session_token}"))
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .expect("authed invoke");
    assert_eq!(authed_invoke.status(), reqwest::StatusCode::OK);

    // 4.2. 即使携带会话凭证，不透明源（Origin: null，沙箱 iframe）发出的请求也必须被拒绝（401）
    let opaque_invoke = client
        .post(format!("{base}/__berth/invoke/get_home_directory"))
        .header("authorization", format!("Bearer {session_token}"))
        .header("origin", "null")
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .expect("opaque origin invoke");
    assert_eq!(opaque_invoke.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 4.5. 本地桌面插件资源路由：缺令牌或错令牌返回 401，有效 pluginToken 放行（不存在的插件返回 404）
    let unauth_plugin = client
        .get(format!("{base}/__berth/plugin/-/nonexistent/index.html"))
        .send()
        .await
        .expect("unauth plugin asset");
    assert_eq!(unauth_plugin.status(), reqwest::StatusCode::UNAUTHORIZED);

    let wrong_plugin = client
        .get(format!(
            "{base}/__berth/plugin/{}/nonexistent/index.html",
            handshake.rpc_token
        ))
        .send()
        .await
        .expect("wrong plugin token");
    assert_eq!(wrong_plugin.status(), reqwest::StatusCode::UNAUTHORIZED);

    let authed_plugin = client
        .get(format!(
            "{base}/__berth/plugin/{}/nonexistent/index.html",
            handshake.plugin_token
        ))
        .send()
        .await
        .expect("authed plugin asset");
    assert_eq!(authed_plugin.status(), reqwest::StatusCode::NOT_FOUND);

    // 5. 关闭 stdin 模拟父进程退出/被 SIGKILL：宿主必须在 ≤1s 内退出并释放 host_lock
    let close_at = Instant::now();
    drop(child.stdin.take());
    let deadline = close_at + Duration::from_secs(1);
    let status = loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            panic!("berth-desktop-host did not exit within 1s after stdin EOF");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    let elapsed = close_at.elapsed();
    assert!(status.success(), "expected exit 0, got {status}");
    assert!(
        elapsed <= Duration::from_secs(1),
        "host exited too slowly: {elapsed:?}"
    );
    eprintln!("berth-desktop-host exited in {elapsed:?} after stdin EOF");

    // 6. 验证 host_lock 已释放，可以立即重新获取
    #[cfg(unix)]
    {
        let lock = berth_core::host_lock::hold(&data_dir);
        assert!(lock.is_some(), "host_lock should be released after exit");
    }
}
