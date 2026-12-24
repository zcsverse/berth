//! 前端静态资源的两种来源：dev 转发 Next dev server；目录（静态导出的 `out/`）。

use crate::call_steps::TimedSend;
use std::path::{Component, Path, PathBuf};

use hyper::header::{self, HeaderMap};

/// 转发到 Next dev server（`base` 如 `http://localhost:3000`）。
pub async fn from_dev_server(
    base: &str,
    path: &str,
    query: &str,
    headers: &HeaderMap,
) -> Result<(String, Vec<u8>), String> {
    let url = format!("{}{path}{query}", base.trim_end_matches('/'));
    // RSC 请求头（`RSC`、`Next-Router-*`、`Next-Url`）必须带上：缺了 Next dev 回整页 HTML，
    // 前端认不出 RSC 载荷，每次路由跳转都退化成整页重载。
    let mut request = reqwest::Client::new().get(&url);
    for (name, value) in headers {
        let name = name.as_str();
        if name == "rsc" || name.starts_with("next-") {
            request = request.header(name, value.as_bytes());
        }
    }
    let response = request.timed_send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("{url}: {}", response.status()));
    }
    let mime = response
        .headers()
        .get(header::CONTENT_TYPE.as_str())
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    Ok((mime, bytes.to_vec()))
}

/// 从静态导出目录读：与 Tauri 内嵌资源同样依次试 `<路径>`、`<路径>.html`、`<路径>/index.html`。
pub async fn from_dir(root: &Path, path: &str) -> Result<(String, Vec<u8>), String> {
    let relative: PathBuf = Path::new(path)
        .components()
        .filter(|component| matches!(component, Component::Normal(_)))
        .collect();
    if Path::new(path).components().any(|c| c == Component::ParentDir) {
        return Err(format!("{path} not found"));
    }
    let base = root.join(&relative);
    let candidates = if relative.as_os_str().is_empty() {
        vec![root.join("index.html")]
    } else {
        vec![base.clone(), base.with_extension("html"), base.join("index.html")]
    };
    for file in candidates {
        if let Ok(bytes) = tokio::fs::read(&file).await {
            return Ok((mime(&file).to_owned(), bytes));
        }
    }
    Err(format!("{path} not found"))
}

/// 从编译期内嵌表读：路径解析规则与 [`from_dir`] 一致（依次试 `<路径>`、`<路径>.html`、`<路径>/index.html`）。
pub fn from_embedded<'a>(
    lookup: impl Fn(&str) -> Option<&'a [u8]>,
    path: &str,
) -> Result<(String, Vec<u8>), String> {
    if Path::new(path)
        .components()
        .any(|c| c == Component::ParentDir)
    {
        return Err(format!("{path} not found"));
    }
    let parts: Vec<&str> = Path::new(path)
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect();
    let candidates = if parts.is_empty() {
        vec!["index.html".to_owned()]
    } else {
        let joined = parts.join("/");
        vec![
            joined.clone(),
            format!("{joined}.html"),
            format!("{joined}/index.html"),
        ]
    };
    for candidate in candidates {
        if let Some(bytes) = lookup(&candidate) {
            return Ok((mime(Path::new(&candidate)).to_owned(), bytes.to_vec()));
        }
    }
    Err(format!("{path} not found"))
}

// ponytail: 只列静态导出里出现的类型；新类型落到 octet-stream 时补一行。
fn mime(file: &Path) -> &'static str {
    match file.extension().and_then(|ext| ext.to_str()).unwrap_or_default() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "txt" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        "bcmap" => "application/octet-stream",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn resolves_pages_like_the_embedded_assets() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("index.html"), "home").unwrap();
        std::fs::write(root.path().join("workspace.html"), "ws").unwrap();
        std::fs::create_dir(root.path().join("_next")).unwrap();
        std::fs::write(root.path().join("_next/app.js"), "js").unwrap();
        let read = |path: &'static str| super::from_dir(root.path(), path);
        assert_eq!(read("/").await.unwrap().1, b"home");
        assert_eq!(read("/workspace").await.unwrap().1, b"ws");
        let (mime, bytes) = read("/_next/app.js").await.unwrap();
        assert_eq!((mime.as_str(), bytes.as_slice()), ("text/javascript; charset=utf-8", &b"js"[..]));
        assert!(read("/../etc/passwd").await.is_err());
        assert!(read("/missing").await.is_err());
    }

    #[test]
    fn resolves_embedded_pages_and_blocks_traversal() {
        let lookup = |path: &str| -> Option<&'static [u8]> {
            match path {
                "index.html" => Some(b"home"),
                "workspace.html" => Some(b"ws"),
                "_next/app.js" => Some(b"js"),
                _ => None,
            }
        };
        assert_eq!(super::from_embedded(lookup, "/").unwrap().1, b"home");
        assert_eq!(super::from_embedded(lookup, "/workspace").unwrap().1, b"ws");
        let (mime, bytes) = super::from_embedded(lookup, "/_next/app.js").unwrap();
        assert_eq!((mime.as_str(), bytes.as_slice()), ("text/javascript; charset=utf-8", &b"js"[..]));
        assert!(super::from_embedded(lookup, "/../etc/passwd").is_err());
        assert!(super::from_embedded(lookup, "/missing").is_err());
    }
}
