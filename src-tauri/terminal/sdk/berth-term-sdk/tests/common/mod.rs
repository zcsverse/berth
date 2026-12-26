#[cfg(unix)]
pub mod unix_smoke;

#[cfg(windows)]
pub mod windows_smoke;

/// 轮询可见画面，直到出现 `text`。
#[allow(dead_code)]
pub async fn wait_for_text(
    pane: &berth_term_sdk::Pane,
    text: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    while !pane.snapshot().await?.visible_text().contains(text) {
        if tokio::time::Instant::now() >= deadline {
            return Err(format!("画面里没有出现 {text:?}").into());
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    Ok(())
}
