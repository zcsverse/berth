//! 消息内容：客户端请求、节点回复与节点推送（帧与会话见 [`crate::frame`] / [`crate::session`]）。
//!
//! 一条消息 = `u32 头长` + JSON 头 + 原始字节。隧道字节、文件内容放在原始字节里，不进 JSON。
//!
//! - 请求：头是 [`Request`]；`Send`、`PutChunk` 的内容在原始字节里。
//! - 回复：与请求同 id，头是 [`Reply`]。
//! - 推送：节点发起的消息（不需要回复），头是 [`Push`]；`Data` 的字节在原始字节里。
//!
//! 对方项目的内容（文件、终端、会话……）不走这里的专用请求：经隧道（`Connect` / `Send` / `Shut`）
//! 直接用对方 GUI 的命令，界面与数据形状与本机一致。这里只剩 GUI 不运行时也要用的：设备概览、
//! 添加项目、浏览目录、启动栏、文件传输。

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::frame::Priority;

/// 单个 `PutChunk` 的上限。
pub const MAX_PUT_CHUNK: usize = 1024 * 1024;

/// 客户端请求。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    /// 设备概览：主机信息、打开的项目、对方 GUI 的设备 socket（一次取齐）。
    Device,
    /// 在对方 Berth 注册项目（不挂载）。
    ProjectAdd {
        /// 对方机器上的绝对路径。
        path: String,
    },
    /// 浏览对方目录（添加项目用）：只列子目录名，限对方家目录之内；不给路径时为家目录。
    Dirs {
        /// 绝对路径。
        #[serde(default)]
        path: Option<String>,
    },
    /// 开始或续上一次上传：回已收到的字节数。
    PutBegin {
        /// 目标绝对路径。
        path: String,
        /// 总字节数。
        size: u64,
        /// 内容 sha256（十六进制）；同一内容的未完成上传从断点续上。
        sha256: String,
    },
    /// 上传一块（内容在原始字节里），`offset` 必须等于已收到的字节数。
    PutChunk {
        /// 目标绝对路径。
        path: String,
        /// 内容 sha256。
        sha256: String,
        /// 本块起点。
        offset: u64,
    },
    /// 收齐后校验哈希并落盘。
    PutFinish {
        /// 目标绝对路径。
        path: String,
        /// 内容 sha256。
        sha256: String,
    },
    /// 开始一次下载：回 `{ size, sha256 }`。
    GetBegin {
        /// 对方项目之内的绝对路径。
        path: String,
    },
    /// 下载一块：内容在回复的原始字节里，不超过 `len`（上限 [`MAX_PUT_CHUNK`]）；到文件尾为空。
    GetChunk {
        /// 对方项目之内的绝对路径。
        path: String,
        /// 本块起点。
        offset: u64,
        /// 要的字节数。
        len: u64,
    },
    /// 设备窗口的连接隧道：打开一条到对方 GUI 设备 socket 的字节流（编号由客户端给）。
    Connect {
        /// 流编号。
        stream: u64,
        /// 这条流的发送优先级。
        lane: Lane,
    },
    /// 往流里写（字节在原始字节里）；`offset` 是这条流已写的累计字节数，接收端按它排序。
    Send {
        /// 流编号。
        stream: u64,
        /// 发送优先级（同 `Connect`）。
        lane: Lane,
        /// 本块起始的累计偏移。
        offset: u64,
    },
    /// 关闭流。
    Shut {
        /// 流编号。
        stream: u64,
    },
    /// 资源快照（[`crate::stats::collect`] 的结果）。无参。
    Stats,
    /// SSH 引导升级 QUIC：请求远端开启一次性 UDP 监听并返回端口、证书 SHA-256 指纹与令牌。
    QuicBootstrap,
    /// 下发或更新节点探针运行配置（周期流量配额与 TCPing 探测目标）。
    ProbeSync {
        /// 探针运行配置。
        config: crate::probe::ProbeRuntimeConfig,
    },
    /// 拉取节点探针快照（周期流量累计与各目标延迟/丢包环形历史）。
    ProbeSnapshot,
    /// 拉取节点探针长周期（默认 24h）延迟历史与统计摘要。
    ProbeHistory {
        /// 查询时间窗（小时，默认 24，上限 24）。
        #[serde(default)]
        hours: Option<u16>,
    },
    /// 取节点本机 `berth service logs` 最近 N 行（没有常驻服务时退回 `~/.berth/logs`）。
    ServiceLogs {
        /// 行数。
        lines: u32,
    },
    /// 平滑重启节点本机 `berth serve`（先回复，稍后在后台执行；不动 `berth-termd`）。
    ServiceRestart,
    /// 节点本机执行 `berth self-update`，回复其输出后在后台重启 `berth serve`。
    SelfUpdate {
        /// 目标版本；缺省为最新。
        #[serde(default)]
        version: Option<String>,
    },
    /// 查询远端项目内路径的元数据。
    VfsStat {
        /// 远端节点上的绝对路径。
        path: String,
    },
    /// 列出远端项目内目录的直接子条目。
    VfsReaddir {
        /// 远端节点上的目录绝对路径。
        path: String,
    },
    /// 采集远端项目目录树元数据快照（用于挂载预热）。
    VfsTreeSnapshot {
        /// 远端节点上的根目录绝对路径。
        root: String,
        /// 跳过的目录名（为空时使用默认忽略列表）。
        #[serde(default)]
        ignores: Vec<String>,
        /// 最大条目数上限，防止超大目录撑爆内存（默认 50_000）。
        #[serde(default)]
        max_entries: Option<usize>,
    },
    /// 分块读取远端文件原始内容（结果放在回复原始字节 `body` 中）。
    VfsRead {
        /// 远端节点上的文件绝对路径。
        path: String,
        /// 读取起始字节偏移。
        offset: u64,
        /// 单次读取上限（受 [`MAX_PUT_CHUNK`] 约束）。
        len: u32,
    },
    /// 写入远端文件原始内容（写入字节放在请求原始字节 `body` 中）。
    VfsWrite {
        /// 远端节点上的文件绝对路径。
        path: String,
        /// 写入起始字节偏移。
        offset: u64,
        /// 是否在写入前截断文件。
        #[serde(default)]
        truncate: bool,
    },
    /// 执行远端文件系统变更操作（创建、建目录、删除、重命名、改权限、截断）。
    VfsMutate {
        /// 具体变更操作（线上 JSON 键名为 `mutate`，避免与枚举内联标签 `op` 冲突）。
        #[serde(rename = "mutate")]
        op: VfsMutateOp,
    },
    /// 打开一条远端流式命令执行隧道（复用 `Send` / `Shut` / `Push::Data` / `Push::Closed`，走交互优先级）。
    ExecOpen {
        /// 流编号（由客户端分配）。
        stream: u64,
        /// 远端命令执行规格。
        spec: RemoteExecSpec,
    },
}

/// 远端虚拟文件系统条目类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VfsEntryKind {
    /// 常规文件。
    File,
    /// 目录。
    Dir,
    /// 符号链接。
    Symlink,
}

/// 远端虚拟文件系统条目元数据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VfsStatInfo {
    /// 条目类型。
    pub kind: VfsEntryKind,
    /// 文件大小（字节）。
    pub size: u64,
    /// POSIX 权限位（Windows 节点映射为 `0o644` / `0o755`）。
    pub mode: u32,
    /// 最后修改时间（相对 Unix 纪元的纳秒数）。
    pub mtime_ns: i64,
    /// 节点上稳定的虚拟 inode。
    pub inode: u64,
    /// 轻量版本戳（如 `"{size}:{mtime_ns}"`），用于内容缓存快速校验。
    pub etag: String,
    /// 若为符号链接，返回目标路径（指向项目外绝对路径时置为 `None` 防止越界）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symlink_target: Option<String>,
}

/// 远端目录子条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VfsDirEntry {
    /// 条目文件名。
    pub name: String,
    /// 条目元数据。
    pub stat: VfsStatInfo,
}

/// 远端文件系统变更操作。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum VfsMutateOp {
    /// 创建文件。
    Create {
        /// 目标绝对路径。
        path: String,
        /// POSIX 权限位。
        mode: u32,
        /// 为 `true` 时若文件已存在则报错。
        exclusive: bool,
    },
    /// 创建目录。
    Mkdir {
        /// 目标绝对路径。
        path: String,
        /// POSIX 权限位。
        mode: u32,
    },
    /// 删除文件或符号链接。
    Unlink {
        /// 目标绝对路径。
        path: String,
    },
    /// 删除空目录。
    Rmdir {
        /// 目标绝对路径。
        path: String,
    },
    /// 重命名或移动条目。
    Rename {
        /// 源绝对路径。
        from: String,
        /// 目标绝对路径。
        to: String,
        /// 为 `false` 且目标已存在时拒绝覆盖。
        replace: bool,
    },
    /// 修改权限位。
    Chmod {
        /// 目标绝对路径。
        path: String,
        /// 新的 POSIX 权限位。
        mode: u32,
    },
    /// 截断或扩展文件长度。
    Truncate {
        /// 目标绝对路径。
        path: String,
        /// 目标长度（字节）。
        size: u64,
    },
}

/// 远端流式命令执行规格。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteExecSpec {
    /// 远端节点上的真实工作目录。
    pub cwd: String,
    /// 完整命令参数（`argv[0]` 为可执行文件或 shell 名）。
    pub argv: Vec<String>,
    /// 增量环境变量（已过滤掉调用方本地私密/路径变量）。
    #[serde(default)]
    pub env: Vec<(String, String)>,
    /// 若分配 PTY 则传行列数；普通管道命令为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pty_size: Option<(u16, u16)>,
    /// 远端节点追踪变更文件的根目录（通常等于远端项目根）。
    pub watch_root: String,
}

/// 远端命令退出状态与文件变更摘要（用于 `ExecFrame::Exit` JSON 载荷）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteExecExit {
    /// 进程退出码。
    pub exit_code: i32,
    /// 若被信号终止，记录对应信号编号。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal: Option<i32>,
    /// 命令执行期间 `watch_root` 下发生新增、修改或删除的相对路径列表。
    #[serde(default)]
    pub changed_paths: Vec<String>,
    /// 变更文件数超过阈值（1000）时置为 `true`，此时 `changed_paths` 为空。
    #[serde(default)]
    pub truncated_changes: bool,
}

/// 隧道流的优先级（线上形式）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Lane {
    /// 终端专线。
    Interactive,
    /// 命令线。
    Normal,
    /// 静态资源等大块。
    Bulk,
}

impl From<Lane> for Priority {
    fn from(lane: Lane) -> Self {
        match lane {
            Lane::Interactive => Priority::Interactive,
            Lane::Normal => Priority::Normal,
            Lane::Bulk => Priority::Bulk,
        }
    }
}

impl Request {
    /// 发送优先级：隧道按流的道（终端专线插队），传输只用空闲带宽，其余普通。
    pub fn priority(&self) -> Priority {
        match self {
            Request::Connect { lane, .. } | Request::Send { lane, .. } => (*lane).into(),
            Request::ExecOpen { .. } => Priority::Interactive,
            Request::PutBegin { .. }
            | Request::PutChunk { .. }
            | Request::PutFinish { .. }
            | Request::GetBegin { .. }
            | Request::GetChunk { .. } => Priority::Bulk,
            _ => Priority::Normal,
        }
    }

    /// 只读请求：设备概览、资源与探针数据。组网里非管理端的设备只能发这些；其余（隧道、命令、文件、
    /// 运维）都算操作。新增请求必须在这里归类（穷举，漏了编译不过）。
    pub fn read_only(&self) -> bool {
        match self {
            Request::Device
            | Request::Stats
            | Request::ProbeSnapshot
            | Request::ProbeHistory { .. } => true,
            Request::ProjectAdd { .. }
            | Request::Dirs { .. }
            | Request::PutBegin { .. }
            | Request::PutChunk { .. }
            | Request::PutFinish { .. }
            | Request::GetBegin { .. }
            | Request::GetChunk { .. }
            | Request::Connect { .. }
            | Request::Send { .. }
            | Request::Shut { .. }
            | Request::QuicBootstrap
            | Request::ProbeSync { .. }
            | Request::ServiceLogs { .. }
            | Request::ServiceRestart
            | Request::SelfUpdate { .. }
            | Request::VfsStat { .. }
            | Request::VfsReaddir { .. }
            | Request::VfsTreeSnapshot { .. }
            | Request::VfsRead { .. }
            | Request::VfsWrite { .. }
            | Request::VfsMutate { .. }
            | Request::ExecOpen { .. } => false,
        }
    }

    /// 隧道请求：节点就地处理。
    pub fn tunnel(&self) -> bool {
        matches!(
            self,
            Request::Connect { .. }
                | Request::Send { .. }
                | Request::Shut { .. }
                | Request::ExecOpen { .. }
        )
    }
}

/// 失败原因。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiError {
    /// `not_found` / `conflict` / `forbidden` / `invalid` / `unavailable` / `internal`。
    pub kind: String,
    /// 给人看的说明。
    pub message: String,
    /// 冲突时磁盘上的当前版本等附加信息。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

impl ApiError {
    /// 新错误。
    pub fn new(kind: &str, message: impl Into<String>) -> Self {
        Self {
            kind: kind.to_owned(),
            message: message.into(),
            detail: None,
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

/// 回复头。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reply {
    /// 成功：结果（类型随请求）。
    Ok(Value),
    /// 失败。
    Err(ApiError),
}

/// 节点推送。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Push {
    /// 隧道流读到的字节（在原始字节里）；`offset` 同 [`Request::Send`]。
    Data {
        /// 流编号。
        stream: u64,
        /// 本块起始的累计偏移。
        offset: u64,
    },
    /// 隧道流在节点一侧结束（对方 GUI 关了连接或连不上）。
    Closed {
        /// 流编号。
        stream: u64,
        /// 这条流推过的总字节数：客户端交付到这里再关。
        offset: u64,
    },
}

/// 消息编码。
pub fn encode<T: Serialize>(head: &T, body: &[u8]) -> Vec<u8> {
    let json = serde_json::to_vec(head).expect("api heads serialize");
    let mut out = Vec::with_capacity(4 + json.len() + body.len());
    out.extend_from_slice(&(json.len() as u32).to_le_bytes());
    out.extend_from_slice(&json);
    out.extend_from_slice(body);
    out
}

/// 消息解码：头与原始字节。
pub fn decode<T: DeserializeOwned>(payload: &[u8]) -> Result<(T, &[u8]), ApiError> {
    let invalid = |message: String| ApiError::new("invalid", message);
    let len = payload
        .get(..4)
        .map(|b| u32::from_le_bytes(b.try_into().expect("4 bytes")) as usize)
        .ok_or_else(|| invalid("message too short".into()))?;
    let json = payload
        .get(4..4 + len)
        .ok_or_else(|| invalid("message head truncated".into()))?;
    let head = serde_json::from_slice(json).map_err(|error| invalid(error.to_string()))?;
    Ok((head, &payload[4 + len..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_roundtrip_with_raw_body() {
        let request = Request::Send {
            stream: 7,
            lane: Lane::Interactive,
            offset: 0,
        };
        let bytes = encode(&request, b"\x1b[A");
        let (head, body) = decode::<Request>(&bytes).unwrap();
        assert_eq!(head, request);
        assert_eq!(body, b"\x1b[A");
        assert_eq!(head.priority(), Priority::Interactive);

        let reply = Reply::Err(ApiError::new("conflict", "changed on disk"));
        let bytes = encode(&reply, b"");
        let (head, body) = decode::<Reply>(&bytes).unwrap();
        assert_eq!(head, reply);
        assert!(body.is_empty());
    }

    #[test]
    fn requests_use_snake_case_ops() {
        let json = serde_json::to_value(Request::ProjectAdd {
            path: "/srv/app".into(),
        })
        .unwrap();
        assert_eq!(json["op"], "project_add");
        let parsed: Request = serde_json::from_str(r#"{"op":"device"}"#).unwrap();
        assert_eq!(parsed, Request::Device);

        let snap_json = serde_json::to_value(Request::ProbeSnapshot).unwrap();
        assert_eq!(snap_json["op"], "probe_snapshot");
        assert_eq!(
            serde_json::from_value::<Request>(snap_json).unwrap(),
            Request::ProbeSnapshot
        );

        let sync = Request::ProbeSync {
            config: crate::probe::ProbeRuntimeConfig::default(),
        };
        let sync_json = serde_json::to_value(&sync).unwrap();
        assert_eq!(sync_json["op"], "probe_sync");
        assert_eq!(serde_json::from_value::<Request>(sync_json).unwrap(), sync);

        let hist = Request::ProbeHistory { hours: Some(24) };
        let hist_json = serde_json::to_value(&hist).unwrap();
        assert_eq!(hist_json["op"], "probe_history");
        assert_eq!(serde_json::from_value::<Request>(hist_json).unwrap(), hist);
    }

    #[test]
    fn vfs_and_exec_requests_roundtrip_and_route_priorities() {
        let vfs_stat = Request::VfsStat {
            path: "/srv/app/Cargo.toml".into(),
        };
        assert_eq!(vfs_stat.priority(), Priority::Normal);
        assert!(!vfs_stat.tunnel());
        let stat_json = serde_json::to_value(&vfs_stat).unwrap();
        assert_eq!(stat_json["op"], "vfs_stat");
        assert_eq!(
            serde_json::from_value::<Request>(stat_json).unwrap(),
            vfs_stat
        );

        let vfs_snap = Request::VfsTreeSnapshot {
            root: "/srv/app".into(),
            ignores: vec![".git".into()],
            max_entries: Some(1000),
        };
        assert_eq!(vfs_snap.priority(), Priority::Normal);
        assert_eq!(
            serde_json::from_value::<Request>(serde_json::to_value(&vfs_snap).unwrap()).unwrap(),
            vfs_snap
        );

        let vfs_write = Request::VfsWrite {
            path: "/srv/app/a.bin".into(),
            offset: 4,
            truncate: true,
        };
        let encoded = encode(&vfs_write, b"\x00\x01\xff");
        let (decoded, body) = decode::<Request>(&encoded).unwrap();
        assert_eq!(decoded, vfs_write);
        assert_eq!(body, b"\x00\x01\xff");

        let vfs_mutate = Request::VfsMutate {
            op: VfsMutateOp::Rename {
                from: "/srv/app/a".into(),
                to: "/srv/app/b".into(),
                replace: true,
            },
        };
        let mutate_json = serde_json::to_value(&vfs_mutate).unwrap();
        assert_eq!(mutate_json["op"], "vfs_mutate");
        assert_eq!(mutate_json["mutate"]["kind"], "rename");
        assert_eq!(
            serde_json::from_value::<Request>(mutate_json).unwrap(),
            vfs_mutate
        );

        let exec_open = Request::ExecOpen {
            stream: 42,
            spec: RemoteExecSpec {
                cwd: "/srv/app".into(),
                argv: vec!["cargo".into(), "test".into()],
                env: vec![("RUST_LOG".into(), "debug".into())],
                pty_size: Some((120, 40)),
                watch_root: "/srv/app".into(),
            },
        };
        assert_eq!(exec_open.priority(), Priority::Interactive);
        assert!(exec_open.tunnel());
        let exec_json = serde_json::to_value(&exec_open).unwrap();
        assert_eq!(exec_json["op"], "exec_open");
        assert_eq!(
            serde_json::from_value::<Request>(exec_json).unwrap(),
            exec_open
        );
    }
}
