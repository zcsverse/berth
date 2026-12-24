use std::process::ExitCode;

fn main() -> ExitCode {
    #[cfg(unix)]
    close_inherited_fds();
    // 可能是从某个 Agent 的终端里（或由它触发的更新重启）拉起的。
    berth_term_os::launch_env::leave_pane();
    let args = match berth_desktop_host::parse_args(std::env::args()) {
        Ok(args) => args,
        Err(error) => {
            eprintln!("berth-desktop-host: {error}");
            return ExitCode::from(2);
        }
    };
    match berth_desktop_host::run(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("berth-desktop-host: {error}");
            ExitCode::FAILURE
        }
    }
}

/// Electron（Chromium）打开的文件有些没设 close-on-exec，经 `spawn` 原样进了宿主（实测 67 个：
/// IndexedDB 的 LOCK、GPU 缓存、调试端口的监听 socket…），宿主再起的 git / ssh 等子进程还会接着继承。
/// 宿主只经 stdio 与父进程通信、不接收其他 fd，启动第一件事（任何线程与 fd 创建之前）关掉其余的。
#[cfg(unix)]
fn close_inherited_fds() {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: 单线程、尚未打开任何 fd；只关 3 及以上。
        if unsafe { libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) } == 0 {
            return;
        }
    }
    // SAFETY: 同上；逐个 close 不存在的 fd 只返回 EBADF。
    let max = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) };
    let max = if max > 0 { max.min(65_536) as libc::c_int } else { 1024 };
    for fd in 3..max {
        unsafe { libc::close(fd) };
    }
}
