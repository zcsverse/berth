//! 大条目分块传输：内容按边界切块、按哈希存放，只传对方没有的块。
//!
//! 改了大目录里的一个文件，只重传它附近的几块；线路断了，传完的块不用重来。

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::ops::Range;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use fastcdc::v2020::FastCDC;
use serde_json::{json, Value};

use super::{HubSyncClientError, HubSyncEngine, SessionIdentity};
use crate::client::HubClient;
use crate::pace::Pace;
use crate::protocol::{
    chunk_hash, pack_chunk, unpack_chunk, ChunkManifest, ChunkRef, CHUNKED_KEY, MAX_CHUNKED_BYTES, MAX_CHUNK_BYTES,
};
use crate::MeshError;

const MIN_CHUNK_BYTES: usize = 64 * 1024;
const AVERAGE_CHUNK_BYTES: usize = 256 * 1024;
/// 一块传不成先原地重试几次。
const ATTEMPTS: u32 = 3;

// ponytail: 只放内存，重启后要重新下载；大条目常在重启时没传完的话再落盘。
pub(super) type Partial = Arc<Mutex<HashMap<String, Arc<Vec<u8>>>>>;
/// 半途而废、不再需要的块最多留这么多。
const MAX_PARTIAL_BYTES: usize = 32 * 1024 * 1024;

/// 切块，返回各块的位置与哈希。
fn split(bytes: &[u8]) -> Vec<(Range<usize>, String)> {
    FastCDC::new(bytes, MIN_CHUNK_BYTES, AVERAGE_CHUNK_BYTES, MAX_CHUNK_BYTES)
        .map(|chunk| chunk.offset..chunk.offset + chunk.length)
        .map(|range| (range.clone(), chunk_hash(&bytes[range])))
        .collect()
}

/// 两块两块地传：高延迟线路上不用干等每一块的往返。快慢由 [`Pace`] 管，给终端让路。
async fn in_two_lanes<T, F>(work: Vec<T>, run: impl Fn(T) -> F) -> Result<(), MeshError>
where
    F: Future<Output = Result<(), MeshError>>,
{
    let queue = Mutex::new(work.into_iter());
    let lane = || async {
        loop {
            let next = queue.lock().expect("chunk queue lock").next();
            let Some(next) = next else { return Ok(()) };
            run(next).await?;
        }
    };
    tokio::try_join!(lane(), lane()).map(drop)
}

/// 传输期间一直量线路排队多久，据此调整 `pace`。
async fn paced<T>(client: &HubClient, pace: &Pace, transfer: impl Future<Output = T>) -> T {
    tokio::select! {
        result = transfer => result,
        never = pace.watch(|| async { client.status().await.is_ok() }) => match never {},
    }
}

async fn retrying<T, F>(run: impl Fn() -> F) -> Result<T, MeshError>
where
    F: Future<Output = Result<T, MeshError>>,
{
    let mut attempt = 1;
    loop {
        match run().await {
            Err(MeshError::Hub(reason)) if attempt < ATTEMPTS => {
                tracing::debug!("[hub_sync] 内容块第 {attempt} 次没传成: {reason}");
                tokio::time::sleep(Duration::from_secs(attempt.into())).await;
                attempt += 1;
            }
            result => return result,
        }
    }
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, MeshError> {
    tokio::task::spawn_blocking(work).await.map_err(|err| MeshError::Hub(err.to_string()))
}

impl HubSyncEngine {
    /// 把一份大内容的各块传到守望节点（已有的不传），返回只含清单的条目正文。
    /// 守望节点是旧版、不支持时返回 `None`，由调用方改用整条放在正文里的格式。
    pub async fn upload_chunks(&self, bytes: Vec<u8>) -> Result<Option<Value>, HubSyncClientError> {
        if !self.status().chunks {
            return Ok(None);
        }
        if bytes.len() > MAX_CHUNKED_BYTES {
            let size = bytes.len() / 1024 / 1024;
            return Err(MeshError::Rejected(format!("too large to share: {size} MB")).into());
        }
        let (membership, generation, session) = self.require_online_session()?;
        let client = HubClient::new(&membership.hub_url)?;
        let credential = &membership.device_credential;
        let bytes = Arc::new(bytes);
        let source = bytes.clone();
        let chunks = blocking(move || split(&source)).await?;

        let upload = async {
            let hashes: Vec<&str> = chunks.iter().map(|(_, hash)| hash.as_str()).collect();
            let missing = client.missing_chunks(credential, &hashes).await?;
            let mut missing: HashSet<String> = missing.into_iter().collect();
            let work = chunks.iter().filter(|(_, hash)| missing.remove(hash)).cloned().collect();
            let (client, bytes, pace) = (&client, &bytes, &Arc::new(Pace::new()));
            let transfer = in_two_lanes(work, |(range, hash)| async move {
                let source = bytes.clone();
                let stored = Bytes::from(blocking(move || pack_chunk(&source[range])).await??);
                retrying(|| client.put_chunk(credential, &hash, stored.clone(), pace)).await
            });
            paced(client, pace, transfer).await
        };
        if let Err(err) = upload.await {
            return Err(self.transfer_failed(err, generation, &session).await);
        }
        let refs = chunks.into_iter().map(|(range, hash)| ChunkRef { hash, size: range.len() }).collect();
        Ok(Some(json!({ CHUNKED_KEY: ChunkManifest { size: bytes.len(), chunks: refs } })))
    }

    /// 按正文里的清单拼出内容；正文不是分块的返回 `None`。`seed` 是本机现有的旧内容，与它相同的块不用下载。
    pub async fn download_chunks(&self, body: &Value, seed: Vec<u8>) -> Result<Option<Vec<u8>>, HubSyncClientError> {
        let Some(manifest) = ChunkManifest::from_body(body) else {
            return Ok(None);
        };
        let manifest = manifest.map_err(MeshError::Hub)?;
        let (membership, generation, session) = self.require_online_session()?;
        let client = HubClient::new(&membership.hub_url)?;
        let credential = &membership.device_credential;

        let wanted: HashSet<String> = manifest.chunks.iter().map(|chunk| chunk.hash.clone()).collect();
        let mut have = HashMap::new();
        {
            let mut partial = self.partial.lock().expect("partial chunks lock");
            if partial.values().map(|chunk| chunk.len()).sum::<usize>() > MAX_PARTIAL_BYTES {
                partial.retain(|hash, _| wanted.contains(hash));
            }
            have.extend(partial.iter().filter(|(hash, _)| wanted.contains(*hash)).map(|(h, c)| (h.clone(), c.clone())));
        }
        let (mut have, wanted) = blocking(move || {
            for (range, hash) in split(&seed) {
                if wanted.contains(&hash) {
                    have.entry(hash).or_insert_with(|| Arc::new(seed[range].to_vec()));
                }
            }
            (have, wanted)
        })
        .await?;

        let missing: Vec<&String> = wanted.iter().filter(|hash| !have.contains_key(*hash)).collect();
        let (fetched, pace) = (Mutex::new(Vec::new()), Pace::new());
        let download = in_two_lanes(missing, |hash| {
            let (client, fetched, pace, partial) = (&client, &fetched, &pace, &self.partial);
            async move {
                let chunk = retrying(|| async {
                    let stored = client.get_chunk(credential, hash, pace).await?;
                    let expected = hash.clone();
                    blocking(move || unpack_chunk(&stored, &expected))
                        .await?
                        .ok_or_else(|| MeshError::Hub("下载的内容块已损坏".into()))
                })
                .await?;
                let chunk = Arc::new(chunk);
                partial.lock().expect("partial chunks lock").insert(hash.clone(), chunk.clone());
                fetched.lock().expect("fetched chunks lock").push((hash.clone(), chunk));
                Ok(())
            }
        });
        if let Err(err) = paced(&client, &pace, download).await {
            return Err(self.transfer_failed(err, generation, &session).await);
        }
        have.extend(fetched.into_inner().expect("fetched chunks lock"));
        self.partial.lock().expect("partial chunks lock").retain(|hash, _| !wanted.contains(hash));

        let mut bytes = Vec::with_capacity(manifest.size);
        for chunk in &manifest.chunks {
            bytes.extend_from_slice(&have[&chunk.hash]);
        }
        if bytes.len() != manifest.size {
            return Err(MeshError::Hub("分块清单与内容大小不符".into()).into());
        }
        Ok(Some(bytes))
    }

    /// 块没传成：凭据失效照旧处理；其余先看守望节点还在不在，在的话不算断线。
    async fn transfer_failed(
        &self,
        err: MeshError,
        generation: u64,
        session: &SessionIdentity,
    ) -> HubSyncClientError {
        match err {
            MeshError::Unauthorized(reason) => {
                self.mark_unauthorized(generation, session, reason.clone());
                HubSyncClientError::Unauthorized(reason)
            }
            err @ MeshError::Rejected(_) => err.into(),
            err if self.reachable().await => err.into(),
            _ => HubSyncClientError::OfflineReadOnly,
        }
    }
}
