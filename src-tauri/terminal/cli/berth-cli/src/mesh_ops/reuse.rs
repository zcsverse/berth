//! 常驻进程（MCP）里用完的设备连接留一会儿，下次操作同一台时省掉问 Hub、拨号和握手。
//!
//! 取出即独占，用完再放回：同一条连接不会同时跑两条命令。权限由对方在每个请求上现查，
//! 留着连接不会让被撤销的权限继续有效。

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use berth_mesh::protocol::PeerInfo;
use tokio::time::{sleep, Instant};

use super::MeshPeerSession;

/// 空闲这么久就关：每条连接都要心跳，不为偶尔一次操作一直占着对方。
const IDLE: Duration = Duration::from_secs(60);
/// 每台最多留几条，够同时预览几个终端。
const PER_DEVICE: usize = 4;

/// 按调用方写的设备名存放，后进先出。
struct Shelf<T>(HashMap<String, Vec<(Instant, T)>>);

impl<T> Shelf<T> {
    fn take(&mut self, key: &str, usable: impl Fn(&T) -> bool) -> Option<T> {
        self.expire();
        let kept = self.0.get_mut(key)?;
        while let Some((_, item)) = kept.pop() {
            if usable(&item) {
                return Some(item);
            }
        }
        None
    }

    fn keep(&mut self, key: &str, item: T) {
        let kept = self.0.entry(key.to_owned()).or_default();
        if kept.len() < PER_DEVICE {
            kept.push((Instant::now(), item));
        }
    }

    fn expire(&mut self) {
        self.0.retain(|_, kept| {
            kept.retain(|(since, _)| since.elapsed() < IDLE);
            !kept.is_empty()
        });
    }
}

type Kept = (MeshPeerSession, PeerInfo);

fn shelf() -> MutexGuard<'static, Shelf<Kept>> {
    static SHELF: LazyLock<Mutex<Shelf<Kept>>> = LazyLock::new(|| Mutex::new(Shelf(HashMap::new())));
    SHELF.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(super) fn take(device: &str) -> Option<Kept> {
    shelf().take(device, |(session, _)| session.reusable())
}

pub(super) fn keep(device: &str, session: MeshPeerSession, target: PeerInfo) {
    shelf().keep(device, (session, target));
    tokio::spawn(async {
        sleep(IDLE).await;
        shelf().expire();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_kept_connection_is_exclusive_and_short_lived() {
        let mut shelf = Shelf(HashMap::new());
        shelf.keep("mac", 1);
        assert_eq!(shelf.take("vps", |_| true), None);
        assert_eq!(shelf.take("mac", |_| true), Some(1));
        assert_eq!(shelf.take("mac", |_| true), None, "in use, not shared");
        shelf.keep("mac", 1);
        shelf.keep("mac", 2);
        assert_eq!(shelf.take("mac", |item| *item == 1), Some(1), "broken ones are dropped");
        (0..9).for_each(|n| shelf.keep("mac", n));
        assert_eq!(shelf.0["mac"].len(), PER_DEVICE);
        tokio::time::advance(IDLE).await;
        assert_eq!(shelf.take("mac", |_| true), None);
        assert!(shelf.0.is_empty());
    }
}
