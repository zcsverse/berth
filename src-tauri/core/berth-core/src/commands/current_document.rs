//! 阅读区当前文档的登记入口：查看器上报元数据、可选正文与选区，宿主只保留一份工作区快照。

use crate::app_error::AppCommandError;
use crate::workspace_state::current_document::{
    CurrentDocumentContextStore, SetCurrentDocumentContextRequest,
};

pub async fn set_current_document_context_core(
    store: &CurrentDocumentContextStore,
    request: SetCurrentDocumentContextRequest,
) -> Result<(), AppCommandError> {
    if request.clear {
        store.clear_workspace();
        return Ok(());
    }
    // 任意查看器都可登记，只要有本地源路径；网页这类只有 URL 的不进工作区槽。
    if request.kind.trim().is_empty() || request.kind.len() > 32 || request.url.is_some() {
        return Err(AppCommandError::invalid_input(
            "current document requires a local kind and path",
        ));
    }
    let path = request
        .path
        .filter(|path| {
            path.len() <= 4096 && !path.contains('\0') && std::path::Path::new(path).is_absolute()
        })
        .ok_or_else(|| {
            AppCommandError::invalid_input("workspace source path must be absolute and bounded")
        })?;
    store
        .update_workspace(
            path,
            crate::workspace_state::current_document::WorkspaceMeta {
                kind: request.kind,
                title: request.title.chars().take(512).collect(),
                mime: request.mime.filter(|mime| mime.len() <= 128),
            },
            request.content,
            request.clear_content,
            request.revision,
            request.selection,
            request.clear_selection,
        )
        .map_err(|error| match error {
            crate::workspace_state::current_document::WorkspaceDocumentReadError::StaleSnapshot => {
                AppCommandError::new(
                    crate::app_error::AppErrorCode::SnapshotUnavailable,
                    "workspace editor buffer changed",
                )
            }
            _ => AppCommandError::invalid_input(error.to_string()),
        })
}

pub async fn set_current_document_context(
    core: &crate::Core,
    caller: &crate::router::Caller,
    request: SetCurrentDocumentContextRequest,
) -> Result<(), AppCommandError> {
    let store = &core.current_document;
    if !caller.is_main() {
        return Err(AppCommandError::permission_denied(
            "only the main window may set the current workspace document",
        ));
    }
    if !caller.visible() {
        store.clear_workspace();
        return Ok(());
    }
    if request
        .client_id
        .as_ref()
        .is_some_and(|id| id.is_empty() || id.len() > 64 || id.trim() != id)
    {
        return Err(AppCommandError::invalid_input(
            "client_id must be a non-empty bounded identifier",
        ));
    }
    if !core.workspace_presence.admit(
        request.client_id.as_deref(),
        request.client_hidden,
        request.client_focused,
    ) {
        return Ok(());
    }
    let result = set_current_document_context_core(store, request).await;
    if !caller.visible() {
        store.clear_workspace();
    }
    result
}

/// 本文件的命令登记进核心路由表（[`crate::router`]）。
pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        set_current_document_context(core | caller, request: SetCurrentDocumentContextRequest) =>
            set_current_document_context(&core, &caller, request);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_error::AppErrorCode;
    use crate::workspace_state::current_document::WorkspaceDocumentReadError;
    use berth_control_proto::WorkspaceDocumentParams;

    fn request(value: serde_json::Value) -> SetCurrentDocumentContextRequest {
        serde_json::from_value(value).expect("synthetic document request")
    }

    #[tokio::test]
    async fn workspace_selection_updates_are_scoped_to_the_buffer_and_terminal() {
        use berth_control_proto::{WorkspaceContextParams, WorkspaceContextRead};

        let store = CurrentDocumentContextStore::new();
        let path = "/synthetic/dirty.rs";
        let editor = request(serde_json::json!({
            "kind": "text", "path": path, "revision": "edit1",
            "content": "first\n    中文🧭 part", "selection": {"text": "中文🧭", "location": "2:2"}
        }));
        set_current_document_context_core(&store, editor.clone())
            .await
            .unwrap();
        let mut params = WorkspaceContextParams {
            target_ref: "pane-a".into(),
            read: WorkspaceContextRead::Metadata,
            context_ref: None,
            offset: None,
            lines: None,
        };
        let meta = store.workspace_context(path, &params).unwrap();
        assert!(meta.get("text").is_none());
        assert_eq!(meta["document"]["selection"]["startLine"], 2);
        assert_eq!(meta["document"]["totalLines"], 2);
        params.context_ref = Some(meta["contextRef"].as_str().unwrap().into());
        params.read = WorkspaceContextRead::Selection;
        assert_eq!(
            store.workspace_context(path, &params).unwrap()["text"],
            "中文🧭"
        );
        params.target_ref = "pane-b".into();
        assert!(matches!(
            store.workspace_context(path, &params),
            Err(WorkspaceDocumentReadError::StaleSnapshot)
        ));
        params.target_ref = "pane-a".into();
        let mut clear = SetCurrentDocumentContextRequest {
            selection: None,
            clear_selection: true,
            content: None,
            revision: Some("old".into()),
            ..editor
        };
        assert_eq!(
            set_current_document_context_core(&store, clear.clone())
                .await
                .unwrap_err()
                .code,
            AppErrorCode::SnapshotUnavailable
        );
        assert!(store.workspace_context(path, &params).is_ok());
        clear.revision = Some("edit1".into());
        set_current_document_context_core(&store, clear)
            .await
            .unwrap();
        assert!(matches!(
            store.workspace_context(path, &params),
            Err(WorkspaceDocumentReadError::StaleSnapshot)
        ));
        params.context_ref = None;
        params.read = WorkspaceContextRead::Metadata;
        let updated = store.workspace_context(path, &params).unwrap();
        assert_eq!(
            updated["document"]["snapshotRef"],
            meta["document"]["snapshotRef"]
        );
        assert!(updated["document"]["selection"].is_null());
        params.read = WorkspaceContextRead::Range;
        params.context_ref = Some(updated["contextRef"].as_str().unwrap().into());
        params.offset = Some(2);
        assert_eq!(
            store.workspace_context(path, &params).unwrap()["text"],
            "    中文🧭 part"
        );
    }

    #[tokio::test]
    async fn workspace_accepts_any_viewer_and_reads_its_source_lazily() {
        use berth_control_proto::{WorkspaceContextParams, WorkspaceContextRead};

        let dir = tempfile::tempdir().unwrap();
        let text_path = dir.path().join("clean.rs");
        std::fs::write(&text_path, "one\ntwo\nthree\n").unwrap();
        let store = CurrentDocumentContextStore::new();
        let meta = |store: &CurrentDocumentContextStore, path: &str| {
            store
                .workspace_context(
                    path,
                    &WorkspaceContextParams {
                        target_ref: "pane".into(),
                        read: WorkspaceContextRead::Metadata,
                        context_ref: None,
                        offset: None,
                        lines: None,
                    },
                )
                .unwrap()
        };
        let range = |store: &CurrentDocumentContextStore, path: &str, context_ref: &str| {
            store.workspace_context(
                path,
                &WorkspaceContextParams {
                    target_ref: "pane".into(),
                    read: WorkspaceContextRead::Range,
                    context_ref: Some(context_ref.into()),
                    offset: Some(2),
                    lines: Some(1),
                },
            )
        };

        // PDF：查看器提供抽取文本与页码选区。
        let pdf = "/synthetic/paper.pdf";
        set_current_document_context_core(&store, request(serde_json::json!({
            "kind": "pdf", "path": pdf, "title": "Paper",
            "mime": "application/pdf", "content": "abstract\nbody",
            "selection": {"text": "attention", "location": "page:3"}
        })))
        .await
        .unwrap();
        let m = meta(&store, pdf);
        assert_eq!(m["document"]["kind"], "pdf");
        assert_eq!(m["document"]["title"], "Paper");
        assert_eq!(m["document"]["selection"]["page"], 3);
        assert_eq!(m["document"]["totalLines"], 2);

        // 干净文本：不带快照，读取前由宿主从源文件抽取。
        let path = text_path.to_str().unwrap();
        set_current_document_context_core(&store, request(serde_json::json!({
            "kind": "text", "path": path, "clearContent": true
        })))
        .await
        .unwrap();
        let before = meta(&store, path);
        assert!(before["document"]["totalLines"].is_null());
        let reference = before["contextRef"].as_str().unwrap().to_owned();
        assert!(range(&store, path, &reference).is_err());
        store.extract_workspace(store.workspace_extraction().unwrap()).await;
        assert!(store.workspace_extraction().is_none(), "只抽取一次");
        let after = meta(&store, path);
        assert_eq!(after["contextRef"], before["contextRef"], "抽取不让引用失效");
        assert_eq!(after["document"]["totalLines"], 3);
        assert_eq!(range(&store, path, &reference).unwrap()["text"], "two\n");

        // 超过单次读取上限的大文件：行数按整份源文件，结尾可读。
        let big_path = dir.path().join("big.yaml");
        let big: String = (1..=20_000).map(|n| format!("line {n:05} padding\n")).collect();
        assert!(big.len() > crate::workspace_state::current_document::MAX_DOCUMENT_CONTENT_CHARS);
        std::fs::write(&big_path, &big).unwrap();
        let big_path = big_path.to_str().unwrap();
        set_current_document_context_core(&store, request(serde_json::json!({
            "kind": "text", "path": big_path, "clearContent": true
        })))
        .await
        .unwrap();
        store.extract_workspace(store.workspace_extraction().unwrap()).await;
        let m = meta(&store, big_path);
        assert_eq!(m["document"]["totalLines"], 20_000);
        assert!(m["document"]["note"].is_null());
        let tail = store
            .workspace_context(
                big_path,
                &WorkspaceContextParams {
                    target_ref: "pane".into(),
                    read: WorkspaceContextRead::Range,
                    context_ref: Some(m["contextRef"].as_str().unwrap().into()),
                    offset: Some(20_000),
                    lines: Some(1),
                },
            )
            .unwrap();
        assert_eq!(tail["text"], "line 20000 padding\n");

        // 图片：只给描述和原路径，正文读取明确拒绝。
        let image = "/synthetic/figure.png";
        set_current_document_context_core(&store, request(serde_json::json!({
            "kind": "image", "path": image, "clearContent": true
        })))
        .await
        .unwrap();
        store.extract_workspace(store.workspace_extraction().unwrap()).await;
        let m = meta(&store, image);
        assert!(m["document"]["note"].as_str().unwrap().contains("image-capable"));
        let reference = m["contextRef"].as_str().unwrap().to_owned();
        assert!(range(&store, image, &reference).is_err());

        // 只有 URL 的网页不进工作区槽。
        assert!(set_current_document_context_core(&store, request(serde_json::json!({
            "kind": "web", "path": "/x", "url": "https://example.com"
        })))
        .await
        .is_err());
    }

    #[tokio::test]
    async fn workspace_requires_a_bounded_editor_buffer() {
        let store = CurrentDocumentContextStore::new();

        let editor = request(serde_json::json!({
            "kind": "text", "path": "/synthetic/empty.txt", "content": ""
        }));
        for invalid in [
            SetCurrentDocumentContextRequest {
                path: Some("relative.txt".into()),
                ..editor.clone()
            },
            SetCurrentDocumentContextRequest {
                path: Some(format!("/{}", "a".repeat(4096))),
                ..editor.clone()
            },
            SetCurrentDocumentContextRequest {
                content: None,
                ..editor.clone()
            },
            SetCurrentDocumentContextRequest {
                kind: String::new(),
                ..editor.clone()
            },
            SetCurrentDocumentContextRequest {
                url: Some("https://example.invalid".into()),
                ..editor.clone()
            },
        ] {
            let error = set_current_document_context_core(&store, invalid)
                .await
                .unwrap_err();
            assert_eq!(error.code, AppErrorCode::InvalidInput);
        }
        assert!(matches!(
            store
                .get_workspace(WorkspaceDocumentParams::default())
                .await,
            Err(WorkspaceDocumentReadError::NotFound)
        ));

        set_current_document_context_core(&store, editor.clone())
            .await
            .unwrap();
        assert_eq!(
            store
                .get_workspace(WorkspaceDocumentParams::default())
                .await
                .unwrap()
                .content,
            ""
        );
        set_current_document_context_core(
            &store,
            SetCurrentDocumentContextRequest {
                clear: true,
                ..editor
            },
        )
        .await
        .unwrap();
        assert!(matches!(
            store
                .get_workspace(WorkspaceDocumentParams::default())
                .await,
            Err(WorkspaceDocumentReadError::NotFound)
        ));
    }
}
