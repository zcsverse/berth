//! 本进程服务的数据实例（dev / 正式）：宿主在启动时定一次（桌面按自身是否 debug 构建，berth-host 按
//! `BERTH_INSTANCE`），之后决定库文件名、钥匙串服务名、默认数据目录与默认端口。不用 cargo feature，
//! 免得同一次构建里桌面与无头宿主互相串。

use std::sync::OnceLock;

pub use berth_project_core::instance::BuildInstance;

static CURRENT: OnceLock<BuildInstance> = OnceLock::new();

/// 只认第一次；未设置时为正式实例。
pub fn set(instance: BuildInstance) {
    let _ = CURRENT.set(instance);
}

pub fn current() -> BuildInstance {
    CURRENT.get().copied().unwrap_or(BuildInstance::Release)
}

pub fn is_dev() -> bool {
    current() == BuildInstance::Dev
}

/// dev 与正式版各用一份的取值（端口、cookie 名等同机并存的东西）。
pub fn pick<T>(dev: T, release: T) -> T {
    if is_dev() {
        dev
    } else {
        release
    }
}
