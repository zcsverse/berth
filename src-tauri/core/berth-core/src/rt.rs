//! 后台任务派发：在 tokio 运行时里直接 spawn；不在时（桌面主线程上的同步代码）用宿主登记的运行时。

use std::future::Future;
use std::sync::OnceLock;

use tokio::runtime::Handle;
use tokio::task::JoinHandle;

static HANDLE: OnceLock<Handle> = OnceLock::new();

/// 宿主启动时登记它的 tokio 运行时（桌面是 berth-desktop-host 建的多线程 runtime）。只认第一次。
pub fn set_handle(handle: Handle) {
    let _ = HANDLE.set(handle);
}

pub fn spawn<F>(future: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    match Handle::try_current() {
        Ok(handle) => handle.spawn(future),
        Err(_) => HANDLE
            .get()
            .expect("berth-core: no tokio runtime registered (rt::set_handle)")
            .spawn(future),
    }
}
