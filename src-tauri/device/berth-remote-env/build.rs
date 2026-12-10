//! Windows 平台启用 WinFsp 延迟加载（delayload），避免未安装 WinFsp 时进程启动阶段崩溃。

fn main() {
    #[cfg(target_os = "windows")]
    {
        winfsp::build::winfsp_link_delayload();
    }
}
