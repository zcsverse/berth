//! 借正在运行的 Berth 宿主连组网设备。
//!
//! 中继对同一身份只认最后连上的端点：命令自己再开一个，会把宿主挤下线，两边都可能连不上。

use std::io;

use berth_control_proto::{MeshDialParams, CAPABILITY_MESH_DIAL};
use berth_node::client::{Connector, Link};
use berth_term_ipc::BlockingLocalStream;
use tokio::io::AsyncReadExt;

use super::CONNECT_TIMEOUT;
use crate::gui_client::{resolve_gui_endpoint, GuiClientError, GuiControlSession};

enum Dial {
    Connected(Link),
    /// 宿主没在运行、版本太旧，或不是同一个身份：没有端点可借，也就不会相撞。
    NoHost,
    /// 宿主在，但没连上对方。
    Failed(GuiClientError),
}

/// 经宿主连接的 [`Connector`]；没有宿主可借时返回 `None`，由调用方自己开端点。
pub(super) async fn connector(params: MeshDialParams) -> Option<Connector> {
    let mut first = match dial(params.clone()).await {
        Dial::NoHost => return None,
        Dial::Connected(link) => Some(link),
        Dial::Failed(_) => None,
    };
    Some(Box::new(move || {
        let (ready, params) = (first.take(), params.clone());
        Box::pin(async move {
            if let Some(link) = ready {
                return Ok(link);
            }
            match dial(params).await {
                Dial::Connected(link) => Ok(link),
                Dial::NoHost => Err(io::Error::new(io::ErrorKind::NotConnected, "Berth is not running")),
                Dial::Failed(error) => Err(io::Error::other(error.message)),
            }
        })
    }))
}

async fn dial(params: MeshDialParams) -> Dial {
    let dialed = tokio::task::spawn_blocking(move || {
        let endpoint = resolve_gui_endpoint(None).ok()?;
        let session = GuiControlSession::connect(&endpoint, CAPABILITY_MESH_DIAL).ok()?;
        match session.mesh_dial(&params, CONNECT_TIMEOUT) {
            Err(error) if error.kind == "not_found" => None,
            dialed => Some(dialed),
        }
    })
    .await;
    match dialed {
        Ok(Some(Ok((stream, buffered)))) => match link(stream, buffered) {
            Ok(link) => Dial::Connected(link),
            Err(_) => Dial::NoHost,
        },
        Ok(Some(Err(error))) => Dial::Failed(error),
        Ok(None) | Err(_) => Dial::NoHost,
    }
}

fn link(stream: BlockingLocalStream, buffered: Vec<u8>) -> io::Result<Link> {
    #[cfg(unix)]
    let (stream, guard) = {
        stream.set_nonblocking(true)?;
        (tokio::net::UnixStream::from_std(stream)?, None)
    };
    #[cfg(windows)]
    let (stream, guard) = {
        /// 异步上下文里不能直接丢弃 Runtime。
        struct Driver(Option<tokio::runtime::Runtime>);
        impl Drop for Driver {
            fn drop(&mut self) {
                if let Some(runtime) = self.0.take() {
                    runtime.shutdown_background();
                }
            }
        }
        let (pipe, runtime) = stream.into_async_parts();
        (pipe, Some(Box::new(Driver(Some(runtime))) as Box<dyn Send>))
    };
    let (reader, writer) = tokio::io::split(stream);
    Ok(Link {
        reader: Box::new(io::Cursor::new(buffered).chain(reader)),
        writer: Box::new(writer),
        reason: None,
        guard,
        mesh_path: None,
    })
}
