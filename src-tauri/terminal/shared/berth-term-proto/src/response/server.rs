use serde::{Deserialize, Serialize};

/// Response payload for `kill-server`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KillServerResponse;

/// Response payload for `wait-lifecycle-event`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LifecycleEventResponse {
    /// daemon 当前最新的生命周期版本号。
    pub version: u64,
    /// 本次等待是否观察到版本推进；超时返回 `false`。
    pub changed: bool,
}
