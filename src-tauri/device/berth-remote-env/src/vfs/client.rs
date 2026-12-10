//! 基于 `berth_node::client::Client` 的远端 [`VfsBackend`] 实现。

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use berth_node::api::{Request, VfsDirEntry, VfsMutateOp, VfsStatInfo};
use berth_node::client::Client;

use crate::vfs::{VfsBackend, VfsTreeSnapshot, DEFAULT_VFS_RPC_TIMEOUT};
use crate::RemoteEnvError;

/// 将 [`VfsBackend`] 调用经 `berth-node` 协议转发到节点 B 的客户端适配器。
pub struct NodeVfsBackend {
    client: Arc<Client>,
    rpc_timeout: Duration,
}

impl NodeVfsBackend {
    /// 使用默认 6 秒 RPC 超时构造客户端适配器。
    pub fn new(client: Arc<Client>) -> Self {
        Self::with_timeout(client, DEFAULT_VFS_RPC_TIMEOUT)
    }

    /// 使用自定义单次请求超时构造客户端适配器。
    pub fn with_timeout(client: Arc<Client>, rpc_timeout: Duration) -> Self {
        Self {
            client,
            rpc_timeout,
        }
    }

    /// 返回底层 `berth-node` 客户端句柄。
    pub fn client(&self) -> &Arc<Client> {
        &self.client
    }
}

#[async_trait]
impl VfsBackend for NodeVfsBackend {
    async fn stat(&self, path: &str) -> Result<VfsStatInfo, RemoteEnvError> {
        let req = Request::VfsStat {
            path: path.to_owned(),
        };
        let (value, _) = self
            .client
            .request(&req, &[], self.rpc_timeout)
            .await
            .map_err(RemoteEnvError::from_api_error)?;
        serde_json::from_value(value)
            .map_err(|err| RemoteEnvError::Protocol(format!("decode vfs_stat reply: {err}")))
    }

    async fn readdir(&self, path: &str) -> Result<Vec<VfsDirEntry>, RemoteEnvError> {
        let req = Request::VfsReaddir {
            path: path.to_owned(),
        };
        let (value, _) = self
            .client
            .request(&req, &[], self.rpc_timeout)
            .await
            .map_err(RemoteEnvError::from_api_error)?;
        serde_json::from_value(value)
            .map_err(|err| RemoteEnvError::Protocol(format!("decode vfs_readdir reply: {err}")))
    }

    async fn tree_snapshot(
        &self,
        root: &str,
        ignores: &[String],
        max_entries: Option<usize>,
    ) -> Result<VfsTreeSnapshot, RemoteEnvError> {
        let req = Request::VfsTreeSnapshot {
            root: root.to_owned(),
            ignores: ignores.to_vec(),
            max_entries,
        };
        let (value, _) = self
            .client
            .request(&req, &[], self.rpc_timeout)
            .await
            .map_err(RemoteEnvError::from_api_error)?;
        serde_json::from_value(value).map_err(|err| {
            RemoteEnvError::Protocol(format!("decode vfs_tree_snapshot reply: {err}"))
        })
    }

    async fn read(&self, path: &str, offset: u64, len: u32) -> Result<Vec<u8>, RemoteEnvError> {
        let req = Request::VfsRead {
            path: path.to_owned(),
            offset,
            len,
        };
        let (_, body) = self
            .client
            .request(&req, &[], self.rpc_timeout)
            .await
            .map_err(RemoteEnvError::from_api_error)?;
        Ok(body)
    }

    async fn write(
        &self,
        path: &str,
        offset: u64,
        truncate: bool,
        data: &[u8],
    ) -> Result<VfsStatInfo, RemoteEnvError> {
        let req = Request::VfsWrite {
            path: path.to_owned(),
            offset,
            truncate,
        };
        let (value, _) = self
            .client
            .request(&req, data, self.rpc_timeout)
            .await
            .map_err(RemoteEnvError::from_api_error)?;
        serde_json::from_value(value)
            .map_err(|err| RemoteEnvError::Protocol(format!("decode vfs_write reply: {err}")))
    }

    async fn mutate(&self, op: VfsMutateOp) -> Result<Option<VfsStatInfo>, RemoteEnvError> {
        let req = Request::VfsMutate { op };
        let (value, _) = self
            .client
            .request(&req, &[], self.rpc_timeout)
            .await
            .map_err(RemoteEnvError::from_api_error)?;
        // `Create` / `Mkdir` / `Chmod` / `Truncate` 返回 `VfsStatInfo`；
        // `Unlink` / `Rmdir` / `Rename` 返回 `{ "ok": true }`。
        if value.get("kind").is_some() && value.get("inode").is_some() {
            let stat = serde_json::from_value(value).map_err(|err| {
                RemoteEnvError::Protocol(format!("decode vfs_mutate stat reply: {err}"))
            })?;
            Ok(Some(stat))
        } else {
            Ok(None)
        }
    }
}
