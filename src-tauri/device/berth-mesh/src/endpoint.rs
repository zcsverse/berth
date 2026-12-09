//! 封装自托管的 [`iroh::Endpoint`]：禁止连接公共默认中继与公共 DHT/DNS 发现。

use std::net::SocketAddr;

use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointAddr, RelayMap, RelayMode, RelayUrl};

use crate::{MeshError, NodeId, NodeIdentity, ALPN_BERTH_MESH};

/// [`MeshEndpoint`] 启动配置。
#[derive(Debug, Clone)]
pub struct MeshEndpointConfig {
    /// 本机持久化节点身份。
    pub identity: NodeIdentity,
    /// 可选自定义中继地址。
    ///
    /// - `None`：纯本地直连模式（`RelayMode::Disabled`），不连接任何中继服务器；
    /// - `Some(url)`：仅使用用户自建守望节点中继（`RelayMode::Custom`），不连 `n0.computer`。
    pub relay_url: Option<RelayUrl>,
    /// 监听接受的 ALPN 协议列表（默认包含 [`ALPN_BERTH_MESH`]）。
    pub alpns: Vec<Vec<u8>>,
    /// 可选绑定地址；为 `None` 时使用系统默认 IPv4/IPv6 随机端口。
    pub bind_addr: Option<SocketAddr>,
    /// 是否禁用本地 IP/UDP 直连传输（为 `true` 时强制仅走自定义中继，常用于中继路径测试）。
    pub disable_ip_transports: bool,
}

impl MeshEndpointConfig {
    /// 以指定节点身份构造默认配置（纯直连模式，ALPN 为 [`ALPN_BERTH_MESH`]）。
    pub fn new(identity: NodeIdentity) -> Self {
        Self {
            identity,
            relay_url: None,
            alpns: vec![ALPN_BERTH_MESH.to_vec()],
            bind_addr: None,
            disable_ip_transports: false,
        }
    }

    /// 指定自定义中继服务器地址（自建守望节点）。
    pub fn with_relay_url(mut self, relay_url: Option<RelayUrl>) -> Self {
        self.relay_url = relay_url;
        self
    }

    /// 启用纯中继模式：清除本地 IP 传输，强制所有流量经自定义中继服务器转发。
    pub fn with_relay_only(mut self, relay_only: bool) -> Self {
        self.disable_ip_transports = relay_only;
        self
    }

    /// 指定本地绑定地址（常用于测试绑定 `127.0.0.1:0` 或固定网卡）。
    pub fn with_bind_addr(mut self, bind_addr: SocketAddr) -> Self {
        self.bind_addr = Some(bind_addr);
        self
    }

    /// 覆盖监听的 ALPN 协议列表。
    pub fn with_alpns(mut self, alpns: Vec<Vec<u8>>) -> Self {
        self.alpns = alpns;
        self
    }
}

/// Berth 组网端点封装。
///
/// 底层固定基于 `iroh::endpoint::presets::Minimal` 构建：仅配置 `ring` 加密后端，
/// 不加载任何 `n0.computer` 公共中继预设或公共 DNS/Pkarr 节点发现服务。
#[derive(Debug, Clone)]
pub struct MeshEndpoint {
    endpoint: Endpoint,
    relay_url: Option<RelayUrl>,
}

impl MeshEndpoint {
    /// 按配置绑定并启动本地 [`MeshEndpoint`]。
    pub async fn bind(config: MeshEndpointConfig) -> Result<Self, MeshError> {
        let relay_mode = match &config.relay_url {
            Some(url) => RelayMode::Custom(RelayMap::from(url.clone())),
            None => RelayMode::Disabled,
        };

        let mut builder = Endpoint::builder(presets::Minimal)
            .secret_key(config.identity.secret_key().clone())
            .alpns(config.alpns)
            .relay_mode(relay_mode);

        if config.disable_ip_transports {
            builder = builder.clear_ip_transports();
        } else if let Some(addr) = config.bind_addr {
            builder = builder
                .clear_ip_transports()
                .bind_addr(addr)
                .map_err(|err| MeshError::Bind(err.to_string()))?;
        }

        let endpoint = builder
            .bind()
            .await
            .map_err(|err| MeshError::Bind(err.to_string()))?;

        Ok(Self {
            endpoint,
            relay_url: config.relay_url,
        })
    }

    /// 返回本机节点公钥标识（[`NodeId`]）。
    pub fn node_id(&self) -> NodeId {
        self.endpoint.id()
    }

    /// 返回底层 [`iroh::Endpoint`] 引用。
    pub fn endpoint(&self) -> &Endpoint {
        &self.endpoint
    }

    /// 返回本机当前可达地址（包含已绑定的本地直连地址与自定义中继地址）。
    pub fn addr(&self) -> EndpointAddr {
        self.endpoint.addr()
    }

    /// 返回当前配置的自定义中继地址（纯直连模式下为 `None`）。
    pub fn relay_url(&self) -> Option<&RelayUrl> {
        self.relay_url.as_ref()
    }

    /// 优雅关闭底层端点并冲刷连接关闭帧。
    pub async fn close(self) {
        self.endpoint.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn endpoint_defaults_to_disabled_public_relay_and_accepts_custom_relay() {
        let id = NodeIdentity::generate();
        let expected = id.node_id();

        let direct = MeshEndpoint::bind(
            MeshEndpointConfig::new(id.clone())
                .with_bind_addr("127.0.0.1:0".parse().expect("valid addr")),
        )
        .await
        .expect("bind direct endpoint");
        assert_eq!(direct.node_id(), expected);
        assert!(direct.relay_url().is_none());
        assert!(
            direct.addr().relay_urls().next().is_none(),
            "默认配置不得连接任何 n0.computer 公共中继"
        );
        direct.close().await;

        let custom_url: RelayUrl = "https://relay.example.invalid".parse().expect("valid url");
        let relayed = MeshEndpoint::bind(
            MeshEndpointConfig::new(id)
                .with_relay_url(Some(custom_url.clone()))
                .with_bind_addr("127.0.0.1:0".parse().expect("valid addr")),
        )
        .await
        .expect("bind custom relay endpoint");
        assert_eq!(relayed.relay_url(), Some(&custom_url));
        relayed.close().await;
    }
}
