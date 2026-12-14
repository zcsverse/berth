//! QUIC 传输通道：经已鉴权的 SSH 通道交换临时 UDP 端口、一次性自签证书 SHA-256 指纹与会话令牌后升级，
//! 仅信任该精确指纹（严禁跳过证书校验），UDP 握手超时（≤ 2 秒）时由调用方无感回退至 SSH。

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{Endpoint, ServerConfig, TransportConfig};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{Ed25519KeyPair, KeyPair};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, Error as RustlsError, SignatureScheme};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::client::Link;

const ALPN_BERTH_NODE: &[u8] = b"berth-node-v1";
/// QUIC 默认握手超时（2 秒，超时自动回退 SSH）。
pub const DEFAULT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(2);
/// 令牌字节长度（256-bit）。
const TOKEN_BYTES: usize = 32;

/// SSH 引导协商返回的 QUIC 参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuicBootstrapInfo {
    /// 远端监听的 UDP 端口。
    pub port: u16,
    /// 一次性自签证书的 DER SHA-256 十六进制指纹（小写 64 字符）。
    pub cert_sha256: String,
    /// 一次性会话认证令牌（Base64URL）。
    pub token: String,
}

/// 远端临时 QUIC 监听器。
pub struct QuicListener {
    endpoint: Endpoint,
    info: QuicBootstrapInfo,
}

impl QuicListener {
    /// 绑定随机 UDP 端口并生成一次性 Ed25519 自签证书与会话令牌。
    pub fn bind(bind_addr: SocketAddr) -> io::Result<Self> {
        let (cert, key, cert_sha256) = generate_ephemeral_cert()?;
        let token = generate_token()?;

        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let mut tls = rustls::ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| io::Error::other(e.to_string()))?
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .map_err(|e| io::Error::other(e.to_string()))?;
        tls.alpn_protocols = vec![ALPN_BERTH_NODE.to_vec()];

        let quic_tls =
            QuicServerConfig::try_from(tls).map_err(|e| io::Error::other(e.to_string()))?;
        let mut server_config = ServerConfig::with_crypto(Arc::new(quic_tls));
        server_config.transport_config(Arc::new(transport_config()));

        let endpoint = Endpoint::server(server_config, bind_addr)?;
        let port = endpoint.local_addr()?.port();
        Ok(Self {
            endpoint,
            info: QuicBootstrapInfo {
                port,
                cert_sha256,
                token,
            },
        })
    }

    /// 供 SSH 引导回复的握手信息。
    pub fn info(&self) -> &QuicBootstrapInfo {
        &self.info
    }

    /// 接受一条经过令牌校验的 QUIC 双向流。
    pub async fn accept_authenticated(
        &self,
        timeout: Duration,
    ) -> io::Result<(quinn::RecvStream, quinn::SendStream, quinn::Connection)> {
        let incoming = tokio::time::timeout(timeout, self.endpoint.accept())
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "quic accept timed out"))?
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "quic endpoint closed"))?;
        let conn = tokio::time::timeout(timeout, incoming)
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "quic handshake timed out"))?
            .map_err(|e| io::Error::other(e.to_string()))?;
        let (send, mut recv) = tokio::time::timeout(timeout, conn.accept_bi())
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "quic stream timed out"))?
            .map_err(|e| io::Error::other(e.to_string()))?;

        // 首帧为 `[u16 长度][token 字节]`，常数时间比对令牌。
        let mut len_buf = [0u8; 2];
        tokio::time::timeout(timeout, recv.read_exact(&mut len_buf))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "quic token read timed out"))?
            .map_err(|e| io::Error::other(e.to_string()))?;
        let len = u16::from_be_bytes(len_buf) as usize;
        if len > 256 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "invalid quic auth token length",
            ));
        }
        let mut got = vec![0u8; len];
        tokio::time::timeout(timeout, recv.read_exact(&mut got))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "quic token body timed out"))?
            .map_err(|e| io::Error::other(e.to_string()))?;
        if !ct_eq(&got, self.info.token.as_bytes()) {
            conn.close(1u32.into(), b"unauthorized");
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "quic auth token mismatch",
            ));
        }
        Ok((recv, send, conn))
    }
}

/// 客户端使用 SSH 交换到的精确证书 SHA-256 指纹与令牌建立 QUIC 连接，超时返回错误以便无感回退 SSH。
pub async fn connect_quic(
    host: &str,
    port: u16,
    cert_sha256_hex: &str,
    auth_token: &str,
    timeout: Duration,
) -> io::Result<Link> {
    let expected_sha256 = parse_sha256_hex(cert_sha256_hex)?;
    let addrs: Vec<SocketAddr> = tokio::time::timeout(timeout, tokio::net::lookup_host((host, port)))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "quic dns lookup timed out"))??
        .collect();
    let target = addrs
        .into_iter()
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::AddrNotAvailable, "no address for quic host"))?;

    let bind_addr = match target.ip() {
        IpAddr::V4(_) => SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
        IpAddr::V6(_) => SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0),
    };

    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let verifier = Arc::new(PinnedCertVerifier {
        expected_sha256,
        provider: provider.clone(),
    });
    let mut tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| io::Error::other(e.to_string()))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    tls.alpn_protocols = vec![ALPN_BERTH_NODE.to_vec()];

    let quic_tls =
        QuicClientConfig::try_from(tls).map_err(|e| io::Error::other(e.to_string()))?;
    let mut client_config = quinn::ClientConfig::new(Arc::new(quic_tls));
    client_config.transport_config(Arc::new(transport_config()));

    let mut endpoint = Endpoint::client(bind_addr)?;
    endpoint.set_default_client_config(client_config);

    let connecting = endpoint
        .connect(target, "berth-node")
        .map_err(|e| io::Error::other(e.to_string()))?;
    let conn = tokio::time::timeout(timeout, connecting)
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "quic handshake timed out"))?
        .map_err(|e| io::Error::other(e.to_string()))?;

    let (mut send, recv) = tokio::time::timeout(timeout, conn.open_bi())
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "quic open_bi timed out"))?
        .map_err(|e| io::Error::other(e.to_string()))?;

    let token_bytes = auth_token.as_bytes();
    let len_bytes = (token_bytes.len() as u16).to_be_bytes();
    tokio::time::timeout(timeout, async {
        send.write_all(&len_bytes).await?;
        send.write_all(token_bytes).await?;
        send.flush().await
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "quic token write timed out"))??;

    Ok(Link {
        reader: Box::new(recv),
        writer: Box::new(send),
        reason: None,
        guard: Some(Box::new((endpoint, conn))),
        mesh_path: None,
    })
}

fn transport_config() -> TransportConfig {
    let mut cfg = TransportConfig::default();
    cfg.keep_alive_interval(Some(Duration::from_secs(5)));
    if let Ok(idle) = Duration::from_secs(30).try_into() {
        cfg.max_idle_timeout(Some(idle));
    }
    cfg
}

/// 严格校验证书 DER 的精确 SHA-256 指纹（仅信任刚通过 SSH 交换的一次性证书）。
#[derive(Debug)]
struct PinnedCertVerifier {
    expected_sha256: [u8; 32],
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl ServerCertVerifier for PinnedCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let digest = Sha256::digest(end_entity.as_ref());
        if ct_eq(digest.as_slice(), &self.expected_sha256) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(RustlsError::InvalidCertificate(
                CertificateError::BadSignature,
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn generate_token() -> io::Result<String> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; TOKEN_BYTES];
    rng.fill(&mut bytes)
        .map_err(|_| io::Error::other("csprng failure"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn parse_sha256_hex(hex: &str) -> io::Result<[u8; 32]> {
    let trimmed = hex.trim();
    if trimmed.len() != 64 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid sha256 hex length",
        ));
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = u8::from_str_radix(&trimmed[i * 2..i * 2 + 2], 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid sha256 hex"))?;
    }
    Ok(out)
}

/// 生成一次性 Ed25519 自签 X.509 v3 DER 证书，零外部证书库依赖。
fn generate_ephemeral_cert() -> io::Result<(CertificateDer<'static>, PrivateKeyDer<'static>, String)>
{
    let rng = SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng)
        .map_err(|_| io::Error::other("ed25519 keygen failed"))?;
    let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref())
        .map_err(|_| io::Error::other("ed25519 parse failed"))?;

    let mut serial = [0u8; 8];
    rng.fill(&mut serial)
        .map_err(|_| io::Error::other("serial rng failed"))?;
    serial[0] &= 0x7f;
    if serial[0] == 0 {
        serial[0] = 1;
    }

    // Ed25519 AlgorithmIdentifier: SEQUENCE { OID 1.3.101.112 }
    let alg_id = der_seq(&[der_oid(&[0x2b, 0x65, 0x70])]);
    // Name: CN=berth-node
    let cn = der_seq(&[der_set(&[der_seq(&[
        der_oid(&[0x55, 0x04, 0x03]),
        der_utf8("berth-node"),
    ])])]);
    // Validity: 2025-01-01 ~ 2099-12-31 (GeneralizedTime)
    let validity = der_seq(&[
        der_tlv(0x18, b"20250101000000Z"),
        der_tlv(0x18, b"20991231235959Z"),
    ]);
    // SubjectPublicKeyInfo
    let spki = der_seq(&[alg_id.clone(), der_bit_string(key_pair.public_key().as_ref())]);

    // TBSCertificate
    let tbs = der_seq(&[
        der_tlv(0xa0, &der_int(&[0x02])), // v3
        der_int(&serial),
        alg_id.clone(),
        cn.clone(),
        validity,
        cn,
        spki,
    ]);

    let sig = key_pair.sign(&tbs);
    let cert_der = der_seq(&[tbs, alg_id, der_bit_string(sig.as_ref())]);
    let sha256 = format!("{:x}", Sha256::digest(&cert_der));
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(pkcs8.as_ref().to_vec()));

    Ok((CertificateDer::from(cert_der), key_der, sha256))
}

fn der_tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(content.len() + 5);
    out.push(tag);
    let len = content.len();
    if len < 0x80 {
        out.push(len as u8);
    } else if len <= 0xff {
        out.push(0x81);
        out.push(len as u8);
    } else {
        out.push(0x82);
        out.push((len >> 8) as u8);
        out.push((len & 0xff) as u8);
    }
    out.extend_from_slice(content);
    out
}

fn der_seq(items: &[Vec<u8>]) -> Vec<u8> {
    let mut body = Vec::new();
    for item in items {
        body.extend_from_slice(item);
    }
    der_tlv(0x30, &body)
}

fn der_set(items: &[Vec<u8>]) -> Vec<u8> {
    let mut body = Vec::new();
    for item in items {
        body.extend_from_slice(item);
    }
    der_tlv(0x31, &body)
}

fn der_oid(encoded: &[u8]) -> Vec<u8> {
    der_tlv(0x06, encoded)
}

fn der_utf8(s: &str) -> Vec<u8> {
    der_tlv(0x0c, s.as_bytes())
}

fn der_int(bytes: &[u8]) -> Vec<u8> {
    der_tlv(0x02, bytes)
}

fn der_bit_string(bytes: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(bytes.len() + 1);
    body.push(0); // unused bits = 0
    body.extend_from_slice(bytes);
    der_tlv(0x03, &body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[tokio::test]
    async fn quic_upgrade_succeeds_with_matching_fingerprint_and_token() {
        let listener =
            QuicListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)).unwrap();
        let info = listener.info().clone();

        let server = tokio::spawn(async move {
            let (mut recv, mut send, _conn) = listener
                .accept_authenticated(Duration::from_secs(5))
                .await
                .unwrap();
            let mut buf = [0u8; 4];
            recv.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"ping");
            send.write_all(b"pong").await.unwrap();
            send.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
        });

        let mut link = connect_quic(
            "127.0.0.1",
            info.port,
            &info.cert_sha256,
            &info.token,
            Duration::from_secs(2),
        )
        .await
        .unwrap();

        link.writer.write_all(b"ping").await.unwrap();
        link.writer.flush().await.unwrap();
        let mut reply = [0u8; 4];
        link.reader.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"pong");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn quic_rejects_mismatched_certificate_fingerprint() {
        let listener =
            QuicListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)).unwrap();
        let info = listener.info().clone();
        let wrong_sha256 = "0".repeat(64);

        let err = connect_quic(
            "127.0.0.1",
            info.port,
            &wrong_sha256,
            &info.token,
            Duration::from_secs(2),
        )
        .await
        .err()
        .expect("mismatched fingerprint must fail");
        assert!(
            !err.to_string().is_empty(),
            "expected tls verification error"
        );
    }

    #[tokio::test]
    async fn quic_times_out_cleanly_when_udp_is_blocked() {
        // 绑定一个只收不回的 UDP socket 模拟防火墙静默丢弃 UDP 包。
        let blackhole = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let port = blackhole.local_addr().unwrap().port();
        let started = std::time::Instant::now();

        let err = connect_quic(
            "127.0.0.1",
            port,
            &"a".repeat(64),
            "dummy-token",
            Duration::from_millis(300),
        )
        .await
        .err()
        .expect("blocked udp must time out");

        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(blackhole);
    }
}
