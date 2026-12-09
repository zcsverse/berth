//! 持久化节点身份（Ed25519 私钥，与 [`iroh::SecretKey`] 兼容）。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use iroh::SecretKey;

use crate::{MeshError, NodeId};

/// 节点持久化 Ed25519 身份。
///
/// 同一设备重启后加载同一密钥文件即可保持不变的 [`NodeId`]。
#[derive(Clone)]
pub struct NodeIdentity {
    secret: SecretKey,
}

impl std::fmt::Debug for NodeIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // 避免在日志中泄露私钥，仅输出公开的 NodeId。
        f.debug_struct("NodeIdentity")
            .field("node_id", &self.node_id().to_string())
            .finish()
    }
}

impl NodeIdentity {
    /// 生成全新的随机 Ed25519 节点身份。
    pub fn generate() -> Self {
        Self {
            secret: SecretKey::generate(),
        }
    }

    /// 从已有的 [`iroh::SecretKey`] 构造节点身份。
    pub fn from_secret_key(secret: SecretKey) -> Self {
        Self { secret }
    }

    /// 从 32 字节原始 Ed25519 私钥构造节点身份。
    pub fn from_bytes(bytes: &[u8; 32]) -> Self {
        Self {
            secret: SecretKey::from_bytes(bytes),
        }
    }

    /// 从指定路径加载节点身份；若文件不存在则生成新身份并安全落盘。
    ///
    /// Unix 平台下会严格将密钥文件权限设为 `0600`（仅属主可读写）。
    pub fn load_or_create(path: impl AsRef<Path>) -> Result<Self, MeshError> {
        let path = path.as_ref();
        if path.exists() {
            let identity = Self::load(path)?;
            enforce_owner_only_permissions(path)?;
            return Ok(identity);
        }
        let identity = Self::generate();
        identity.save(path)?;
        Ok(identity)
    }

    /// 从指定路径加载既有节点身份。
    pub fn load(path: impl AsRef<Path>) -> Result<Self, MeshError> {
        let raw = fs::read_to_string(path.as_ref())?;
        let bytes = decode_hex_32(raw.trim())?;
        Ok(Self::from_bytes(&bytes))
    }

    /// 将节点私钥持久化到指定路径（原子写入；Unix 下权限严格为 `0600`）。
    pub fn save(&self, path: impl AsRef<Path>) -> Result<(), MeshError> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }

        let encoded = format!("{}\n", encode_hex(&self.secret.to_bytes()));
        let tmp_name = format!(
            ".{}.tmp.{}",
            path.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("node_identity"),
            std::process::id()
        );
        let tmp_path = path.with_file_name(tmp_name);

        write_secret_file(&tmp_path, encoded.as_bytes())?;
        fs::rename(&tmp_path, path)?;
        enforce_owner_only_permissions(path)?;
        Ok(())
    }

    /// 导出公开的节点标识（[`NodeId`] / `EndpointId`）。
    pub fn node_id(&self) -> NodeId {
        self.secret.public()
    }

    /// 获取底层 [`iroh::SecretKey`] 引用。
    pub fn secret_key(&self) -> &SecretKey {
        &self.secret
    }

    /// 导出 32 字节原始 Ed25519 私钥。
    pub fn to_bytes(&self) -> [u8; 32] {
        self.secret.to_bytes()
    }
}

fn write_secret_file(path: &Path, data: &[u8]) -> Result<(), MeshError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts.open(path)?;
    file.write_all(data)?;
    file.sync_all()?;
    enforce_owner_only_permissions(path)?;
    Ok(())
}

fn enforce_owner_only_permissions(path: &Path) -> Result<(), MeshError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o600);
        fs::set_permissions(path, perms)?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn encode_hex(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex_32(hex: &str) -> Result<[u8; 32], MeshError> {
    if hex.len() != 64 {
        return Err(MeshError::InvalidIdentity(format!(
            "期望 64 字符十六进制私钥，实际长度 {}",
            hex.len()
        )));
    }
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        let pair = &hex[i * 2..i * 2 + 2];
        *slot = u8::from_str_radix(pair, 16)
            .map_err(|err| MeshError::InvalidIdentity(format!("十六进制解码失败: {err}")))?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_persists_node_id_and_enforces_0600() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let key_path = dir.path().join("mesh").join("identity.key");

        let first = NodeIdentity::load_or_create(&key_path).expect("create identity");
        let second = NodeIdentity::load_or_create(&key_path).expect("reload identity");
        assert_eq!(first.node_id(), second.node_id());
        assert_eq!(first.to_bytes(), second.to_bytes());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&key_path)
                .expect("stat key file")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "私钥文件权限必须严格为 0600");
        }
    }

    #[test]
    fn identity_rejects_corrupted_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let key_path = dir.path().join("bad.key");
        fs::write(&key_path, "not-a-valid-key").expect("write bad key");

        let err = NodeIdentity::load(&key_path).unwrap_err();
        assert!(matches!(err, MeshError::InvalidIdentity(_)));
    }
}
