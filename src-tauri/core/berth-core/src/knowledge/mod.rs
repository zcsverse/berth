//! 知识库核心域：`knowledge.digest`（会话摘要）与 `source_capture`（网页来源归档）。

pub mod digest;
pub mod source_capture;

pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes!(table;
        capture_web_source(core, request: source_capture::CaptureWebSourceRequest) =>
            source_capture::capture_web_source_command(&core, request);
    );
}
