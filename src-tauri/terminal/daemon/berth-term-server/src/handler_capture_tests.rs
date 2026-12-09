use std::time::{Duration, Instant};

use super::RequestHandler;
use berth_term_engine::{input::InputParser, Screen};
use berth_term_proto::types::OptionScopeSelector;
use berth_term_proto::{
    CapturePaneRequest, CapturePaneTargetActionRequest, NewSessionRequest, PaneTarget, Request,
    Response, SendKeysRequest, SetOptionByNameRequest, SetOptionMode, ShowBufferRequest,
    TerminalSize,
};
use tokio::time::sleep;

fn session_name(value: &str) -> berth_term_proto::SessionName {
    berth_term_proto::SessionName::new(value).expect("valid session name")
}

fn capture_pane_request(
    target: PaneTarget,
    start: Option<i64>,
    end: Option<i64>,
    print: bool,
    buffer_name: Option<&str>,
) -> CapturePaneRequest {
    CapturePaneRequest {
        target,
        start,
        end,
        print,
        buffer_name: buffer_name.map(str::to_owned),
        alternate: false,
        escape_ansi: false,
        escape_sequences: false,
        join_wrapped: false,
        use_mode_screen: false,
        preserve_trailing_spaces: false,
        do_not_trim_spaces: false,
        pending_input: false,
        quiet: false,
        start_is_absolute: false,
        end_is_absolute: false,
    }
}

async fn create_session(handler: &RequestHandler, name: &str) {
    create_session_with_size(handler, name, TerminalSize { cols: 80, rows: 24 }).await;
}

async fn create_session_with_size(handler: &RequestHandler, name: &str, size: TerminalSize) {
    let response = handler
        .handle(Request::NewSession(NewSessionRequest {
            session_name: session_name(name),
            detached: true,
            size: Some(size),
            environment: None,
        }))
        .await;

    assert!(matches!(response, Response::NewSession(_)));
}

#[tokio::test]
async fn target_action_capture_resolves_raw_target_server_side() {
    let handler = RequestHandler::new();
    create_session_with_size(&handler, "alpha", TerminalSize { cols: 20, rows: 4 }).await;
    let target = PaneTarget::with_window(session_name("alpha"), 0, 0);
    replace_transcript_contents(
        &handler,
        &target,
        TerminalSize { cols: 20, rows: 4 },
        b"target-capture",
    )
    .await;

    let response = handler
        .handle(Request::CapturePaneTargetAction(Box::new(
            CapturePaneTargetActionRequest {
                target: Some("alpha:0.0".to_owned()),
                start: Some(0),
                end: Some(0),
                print: true,
                buffer_name: None,
                alternate: false,
                escape_ansi: false,
                escape_sequences: false,
                join_wrapped: false,
                use_mode_screen: false,
                preserve_trailing_spaces: false,
                do_not_trim_spaces: false,
                pending_input: false,
                quiet: false,
                start_is_absolute: false,
                end_is_absolute: false,
            },
        )))
        .await;
    let Response::CapturePane(response) = response else {
        panic!("expected capture-pane response, got {response:?}");
    };
    let output = response
        .command_output()
        .expect("capture-pane -p returns command output");
    assert_eq!(output.stdout(), b"target-capture\n");
}

async fn replace_transcript_contents(
    handler: &RequestHandler,
    target: &PaneTarget,
    size: TerminalSize,
    content: &[u8],
) {
    let transcript = {
        let state = handler.state.lock().await;
        state
            .transcript_handle(target)
            .expect("session transcript must exist")
    };
    let history_limit = transcript
        .lock()
        .expect("pane transcript mutex must not be poisoned")
        .history_limit();
    let mut screen = Screen::new(size, history_limit);
    let mut parser = InputParser::new();
    parser.parse(content, &mut screen);
    transcript
        .lock()
        .expect("pane transcript mutex must not be poisoned")
        .set_screen_for_test(screen);
}

async fn append_to_transcript(handler: &RequestHandler, target: &PaneTarget, bytes: &[u8]) {
    let transcript = {
        let state = handler.state.lock().await;
        state
            .transcript_handle(target)
            .expect("session transcript must exist")
    };
    transcript
        .lock()
        .expect("pane transcript mutex must not be poisoned")
        .append_bytes(bytes);
}

async fn send_marker(handler: &RequestHandler, target: PaneTarget, marker: &str) {
    let response = handler
        .handle(Request::SendKeys(SendKeysRequest {
            target,
            keys: vec![marker_print_command(marker), "Enter".to_owned()],
        }))
        .await;

    assert!(matches!(response, Response::SendKeys(_)));
}

#[cfg(unix)]
fn marker_print_command(marker: &str) -> String {
    format!("printf '{marker}\\n'")
}

#[cfg(windows)]
fn marker_print_command(marker: &str) -> String {
    format!("echo {marker}")
}

async fn wait_for_capture(handler: &RequestHandler, target: PaneTarget, marker: &str) -> Vec<u8> {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut last_stdout = Vec::new();
    while Instant::now() < deadline {
        let response = handler
            .handle(Request::CapturePane(Box::new(capture_pane_request(
                target.clone(),
                None,
                None,
                true,
                None,
            ))))
            .await;

        let output = response
            .command_output()
            .expect("capture-pane -p returns command output");
        last_stdout = output.stdout().to_vec();
        if String::from_utf8_lossy(output.stdout()).contains(marker) {
            return output.stdout().to_vec();
        }

        sleep(Duration::from_millis(20)).await;
    }

    panic!(
        "capture output never contained marker {marker}; last stdout: {:?}",
        String::from_utf8_lossy(&last_stdout)
    );
}

#[tokio::test]
async fn capture_pane_prints_transcript_without_creating_buffer() {
    let handler = RequestHandler::new();
    let target = PaneTarget::with_window(session_name("alpha"), 0, 0);
    let marker = "handler_capture_print_marker";

    create_session(&handler, "alpha").await;
    send_marker(&handler, target.clone(), marker).await;

    let output = wait_for_capture(&handler, target, marker).await;
    assert!(String::from_utf8_lossy(&output).contains(marker));

    let show = handler
        .handle(Request::ShowBuffer(ShowBufferRequest { name: None }))
        .await;
    assert!(matches!(show, Response::Error(_)));
}

#[tokio::test]
async fn capture_pane_writes_named_buffer() {
    let handler = RequestHandler::new();
    let target = PaneTarget::with_window(session_name("alpha"), 0, 0);
    let marker = "handler_capture_buffer_marker";

    create_session(&handler, "alpha").await;
    send_marker(&handler, target.clone(), marker).await;
    wait_for_capture(&handler, target.clone(), marker).await;

    let capture = handler
        .handle(Request::CapturePane(Box::new(capture_pane_request(
            target,
            None,
            None,
            false,
            Some("capture-buffer"),
        ))))
        .await;
    match capture {
        Response::CapturePane(response) => {
            assert_eq!(response.buffer_name.as_deref(), Some("capture-buffer"));
            assert!(response.command_output().is_none());
        }
        other => panic!("expected capture response, got {other:?}"),
    }

    let show = handler
        .handle(Request::ShowBuffer(ShowBufferRequest {
            name: Some("capture-buffer".to_owned()),
        }))
        .await;
    let output = show.command_output().expect("show-buffer returns output");
    assert!(String::from_utf8_lossy(output.stdout()).contains(marker));
}

#[tokio::test]
async fn capture_pane_do_not_trim_uses_tmux_cell_capacity() {
    let handler = RequestHandler::new();
    let target = PaneTarget::with_window(session_name("capacity"), 0, 0);
    let size = TerminalSize { cols: 20, rows: 6 };

    create_session_with_size(&handler, "capacity", size).await;
    replace_transcript_contents(&handler, &target, size, b"a\r\nabcde\r\nabcdefghij\r\n").await;

    let mut request = capture_pane_request(target, None, None, true, None);
    request.do_not_trim_spaces = true;
    let response = handler
        .handle(Request::CapturePane(Box::new(request)))
        .await;
    let output = response
        .command_output()
        .expect("capture-pane -Np returns command output");
    let output = String::from_utf8(output.stdout().to_vec()).expect("capture output is utf-8");

    assert_eq!(output, "a    \nabcde     \nabcdefghij          \n\n\n\n");
}

#[tokio::test]
async fn alternate_screen_off_keeps_program_output_on_main_screen() {
    let handler = RequestHandler::new();
    let target = PaneTarget::with_window(session_name("altscreen"), 0, 0);
    create_session_with_size(&handler, "altscreen", TerminalSize { cols: 20, rows: 5 }).await;

    let response = handler
        .handle(Request::SetOptionByName(Box::new(SetOptionByNameRequest {
            scope: OptionScopeSelector::WindowGlobal,
            name: "alternate-screen".to_owned(),
            value: Some("off".to_owned()),
            mode: SetOptionMode::Replace,
            only_if_unset: false,
            unset: false,
            unset_pane_overrides: false,
            format: false,
            format_target: None,
        })))
        .await;
    assert!(matches!(response, Response::SetOptionByName(_)));

    append_to_transcript(
        &handler,
        &target,
        b"\x1b[2J\x1b[H\x1b[?1049hALTLINE\r\n\x1b[?1049lMAINLINE\r\n",
    )
    .await;

    let response = handler
        .handle(Request::CapturePane(Box::new(capture_pane_request(
            target, None, None, true, None,
        ))))
        .await;
    let output = response
        .command_output()
        .expect("capture-pane -p returns command output");
    let output = String::from_utf8(output.stdout().to_vec()).expect("capture output is utf8");
    assert!(output.contains("ALTLINE"), "{output:?}");
    assert!(output.contains("MAINLINE"), "{output:?}");
}

#[tokio::test]
async fn viewport_first_and_history_page_capture_5000_colored_lines_accurately() {
    let handler = RequestHandler::new();
    let target = PaneTarget::with_window(session_name("viewport5k"), 0, 0);

    // 先把全局 history-limit 调大，确保新建 pane 完整保留 5000 行彩色输出。
    let _ = handler
        .handle(Request::SetOptionByName(Box::new(SetOptionByNameRequest {
            scope: OptionScopeSelector::SessionGlobal,
            name: "history-limit".to_owned(),
            value: Some("6000".to_owned()),
            mode: SetOptionMode::Replace,
            only_if_unset: false,
            unset: false,
            unset_pane_overrides: false,
            format: false,
            format_target: None,
        })))
        .await;
    create_session_with_size(&handler, "viewport5k", TerminalSize { cols: 80, rows: 24 }).await;

    let mut payload = Vec::new();
    for line in 1..=5000 {
        payload.extend_from_slice(format!("\x1b[32mline-{line:04}\x1b[0m\r\n").as_bytes());
    }
    append_to_transcript(&handler, &target, &payload).await;

    // 1. 首屏优先（当前可见视口 + 1 屏上方上下文：start = -24, end = None）
    let mut viewport_req = capture_pane_request(target.clone(), Some(-24), None, true, None);
    viewport_req.escape_ansi = true;
    viewport_req.join_wrapped = true;
    let viewport_res = handler
        .handle(Request::CapturePane(Box::new(viewport_req)))
        .await;
    let viewport_bytes = viewport_res
        .command_output()
        .expect("viewport capture returns stdout")
        .stdout()
        .to_vec();
    let viewport_text = String::from_utf8_lossy(&viewport_bytes);
    assert!(viewport_text.contains("line-5000"), "首屏必须包含最新输出");
    assert!(
        !viewport_text.contains("line-0001"),
        "首屏不应包含最早的历史行"
    );
    assert!(
        viewport_bytes.len() < 10 * 1024,
        "首屏未压缩载荷也应远小于 10 KB，实际 {}B",
        viewport_bytes.len()
    );

    // 2. 分页向前拉取 500 行历史（[-524 ..= -25]）
    let mut page_req = capture_pane_request(target, Some(-524), Some(-25), true, None);
    page_req.escape_ansi = true;
    page_req.join_wrapped = true;
    let page_res = handler
        .handle(Request::CapturePane(Box::new(page_req)))
        .await;
    let page_bytes = page_res
        .command_output()
        .expect("history page capture returns stdout")
        .stdout()
        .to_vec();
    let page_text = String::from_utf8_lossy(&page_bytes);
    let lines: Vec<&str> = page_text.lines().collect();
    assert_eq!(lines.len(), 500, "单页应精确返回 500 行历史");
    assert!(
        !page_text.contains("line-5000"),
        "历史页不应与可见区最新行重叠"
    );
    // 验证页内顺序单调递增、无颠倒
    let first_num = lines
        .first()
        .and_then(|l| l.split("line-").nth(1))
        .and_then(|s| s.get(..4))
        .and_then(|s| s.parse::<u32>().ok())
        .expect("parse first line number");
    let last_num = lines
        .last()
        .and_then(|l| l.split("line-").nth(1))
        .and_then(|s| s.get(..4))
        .and_then(|s| s.parse::<u32>().ok())
        .expect("parse last line number");
    assert_eq!(last_num - first_num + 1, 500);
}
