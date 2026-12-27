//! storage@1（无需权限）：插件自己的数据。
//! - 键值（`get` / `set` / `remove`）整份存 `<state>/storage.json`，适合配置；
//! - 条目（`entries` / `putEntry` / `removeEntry`）一条一个文件 `<state>/<集合>/<id>.json`：
//!   几个进程、几台设备同时写不同的条目互不覆盖，可以在 tool.json `sharedData` 里声明共享。

use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use crate::rpc::{str_param, ApiError, ApiResult, Host};

const FILE: &str = "storage.json";

pub fn call(host: &Host, name: &str, params: &Value) -> Option<ApiResult> {
    Some(match name {
        "get" => str_param(params, "key")
            .and_then(|key| Ok(read(host)?.remove(key).unwrap_or(Value::Null))),
        "set" => str_param(params, "key").and_then(|key| {
            let mut data = read(host)?;
            data.insert(key.to_owned(), params["value"].clone());
            write(host, data)
        }),
        "remove" => str_param(params, "key").and_then(|key| {
            let mut data = read(host)?;
            data.remove(key);
            write(host, data)
        }),
        "entries" => collection(host, params).and_then(|dir| entries(&dir)),
        "putEntry" => entry(host, params).and_then(|path| write_json(&path, &params["value"])),
        "removeEntry" => entry(host, params).and_then(|path| match std::fs::remove_file(&path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                Err(ApiError::io("storage", error))
            }
            _ => Ok(Value::Null),
        }),
        _ => return None,
    })
}

fn read(host: &Host) -> Result<Map<String, Value>, ApiError> {
    let path = host.state_dir.join(FILE);
    match std::fs::read(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(ApiError::io("storage", error)),
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| {
            ApiError::new(
                crate::rpc::Reason::Internal,
                format!("storage.json: {error}"),
            )
        }),
    }
}

/// 集合名与条目 id 直接当文件名。
fn name(params: &Value, key: &str) -> Result<String, ApiError> {
    let name = str_param(params, key)?;
    let valid = !name.starts_with('.')
        && (1..=128).contains(&name.len())
        && name.chars().all(|ch| ch.is_ascii_alphanumeric() || "._-".contains(ch));
    if !valid {
        return Err(ApiError::invalid(format!(
            "{key} must match [A-Za-z0-9_-][A-Za-z0-9._-]* (max 128 chars)"
        )));
    }
    Ok(name.to_owned())
}

fn collection(host: &Host, params: &Value) -> Result<PathBuf, ApiError> {
    Ok(host.state_dir.join(name(params, "collection")?))
}

fn entry(host: &Host, params: &Value) -> Result<PathBuf, ApiError> {
    Ok(collection(host, params)?.join(format!("{}.json", name(params, "id")?)))
}

/// `[{ id, value }]`，按 id 排序；读不懂的条目跳过，不拖累其他条目。
fn entries(dir: &Path) -> ApiResult {
    let files = match std::fs::read_dir(dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!([])),
        files => files.map_err(|error| ApiError::io("storage", error))?,
    };
    let mut found: Vec<(String, Value)> = files
        .flatten()
        .filter_map(|file| {
            let name = file.file_name().into_string().ok()?;
            let id = name.strip_suffix(".json").filter(|id| !id.starts_with('.'))?;
            Some((id.to_owned(), serde_json::from_slice(&std::fs::read(file.path()).ok()?).ok()?))
        })
        .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(found.into_iter().map(|(id, value)| json!({ "id": id, "value": value })).collect())
}

fn write(host: &Host, data: Map<String, Value>) -> ApiResult {
    // ponytail: 整份读改写，并发写会互相覆盖；多方会写的数据用条目存。
    write_json(&host.state_dir.join(FILE), &Value::Object(data))
}

fn write_json(path: &Path, value: &Value) -> ApiResult {
    let text = serde_json::to_string_pretty(value).unwrap_or_default();
    crate::ns::fs::call(
        "writeText",
        &json!({"path": path.to_string_lossy(), "text": text, "mode": 0o600}),
    )
    .unwrap_or(Ok(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(dir: &Path, name: &str, params: Value) -> ApiResult {
        let host = Host {
            plugin_id: "t".into(),
            package: dir.into(),
            permissions: Default::default(),
            state_dir: dir.into(),
            project: Box::new(|| Value::Null),
            sessions: Default::default(),
            cancel: Default::default(),
        };
        super::call(&host, name, &params).unwrap()
    }

    #[test]
    fn entries_are_stored_one_file_each() {
        let dir = tempfile::tempdir().unwrap();
        let list = || call(dir.path(), "entries", json!({ "collection": "notes" })).unwrap();
        assert_eq!(list(), json!([]));
        for (id, value) in [("b", 1), ("a", 2), ("b", 3)] {
            let params = json!({ "collection": "notes", "id": id, "value": value });
            call(dir.path(), "putEntry", params).unwrap();
        }
        std::fs::write(dir.path().join("notes/broken.json"), "{").unwrap();
        assert_eq!(list(), json!([{ "id": "a", "value": 2 }, { "id": "b", "value": 3 }]));
        assert!(dir.path().join("notes/a.json").is_file());
        for _ in 0..2 {
            call(dir.path(), "removeEntry", json!({ "collection": "notes", "id": "a" })).unwrap();
        }
        assert_eq!(list(), json!([{ "id": "b", "value": 3 }]));
        for id in ["../x", "", ".x", "a/b"] {
            assert!(call(dir.path(), "putEntry", json!({ "collection": "notes", "id": id })).is_err());
        }
    }
}
