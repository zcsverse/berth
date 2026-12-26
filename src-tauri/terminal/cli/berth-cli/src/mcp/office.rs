//! `berth_office`：看结构、读内容、批量修改、新建 Word / PPT / Excel。实现在 `berth_core::office`。

use serde_json::{json, Value};

use super::{req_str, skills};

const GUIDE: &str = "office.md";

/// 说明里写参数形状和最容易弄错的几条，不必先读文件；全部写法在 skill 的 `office.md`，参数不对时报错里给出。
pub(super) fn definition() -> Value {
    json!({
        "name": "berth_office",
        "description": "Change an existing .docx, .pptx or .xlsx in place: only the elements you name change, everything else keeps its formatting. Prefer it over Python or XML edits for that; for just reading, or a new file with complex layout, your own tools are fine. Take element paths from `inspect`, put all changes in one `edit`: change text first, then insert, then delete from the end, since earlier ops shift later paths. Charts, comments, tracked changes, animations and merged cells: `officecli --help`.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["inspect", "read", "edit", "create"], "description": "inspect: outline with element paths; read: text and formatting; edit: apply `ops` all or nothing; create: new file from `spec`." },
                "path": { "type": "string", "description": "The file." },
                "targetPath": { "type": "string", "description": "read: element path from inspect, e.g. /body/p[2], /slide[1]/shape[@id=2], /sheet[Sheet1]/cell[B3]." },
                "ops": { "type": "array", "items": { "type": "object" }, "description": "edit, in order: set_text{path,text,format?} (text is the full new text; unchanged words keep their formatting), set_format{path,format} (format: {bold,italic,fontSizePt,color: #RRGGBB,align}, whole paragraph), insert_paragraph{afterPath?,text,heading?}, insert_table_row{tablePath,afterRow?,cells[]}, delete_node{path}, add_slide{afterSlide?,title?,body? string}, delete_slide{slide}, set_cell{path,value} (xlsx only). Each is {op: name, ...}." },
                "spec": { "type": "object", "description": "create: {format: docx, title?, blocks: [{type: heading, level, text} | {type: paragraph, text} | {type: table, rows: string[][]}]} | {format: pptx, slides: [{title, body: string[]}]} | {format: xlsx, sheets: [{name, rows: cell[][]}]}." },
                "maxItems": { "type": "integer", "minimum": 1, "maximum": 2000, "description": "inspect: default 200." },
                "maxBytes": { "type": "integer", "minimum": 512, "maximum": 262144, "description": "inspect: default 32768." }
            },
            "required": ["action", "path"]
        }
    })
}

#[cfg(feature = "serve")]
pub(super) async fn call(args: &Value) -> Result<String, String> {
    use berth_core::office;

    fn parse<T: serde::de::DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
        let value = args.get(key).cloned().ok_or_else(|| format!("missing required argument `{key}`"))?;
        serde_json::from_value(value).map_err(|error| format!("invalid `{key}`: {error}.{}", skills::read_first(GUIDE)))
    }

    let action = req_str(args, "action")?;
    let path = std::path::PathBuf::from(req_str(args, "path")?);
    let args = args.clone();
    super::blocking(move || {
        let result = match action.as_str() {
            "inspect" => {
                let limit = |key, max: u64, min: u64| super::opt_u64(&args, key).map(|n| n.clamp(min, max) as usize);
                let defaults = office::InspectOptions::default();
                let options = office::InspectOptions {
                    max_items: limit("maxItems", 2000, 1).unwrap_or(defaults.max_items),
                    max_bytes: limit("maxBytes", 256 * 1024, 512).unwrap_or(defaults.max_bytes),
                };
                office::inspect(&path, options).map(|found| json!(found))
            }
            "read" => office::read(&path, super::opt_str(&args, "targetPath").as_deref()).map(|found| json!(found)),
            "edit" => office::edit(&path, &parse::<Vec<office::OfficeEditOp>>(&args, "ops")?).map(|done| json!(done)),
            "create" => office::create(&path, &parse::<office::CreateSpec>(&args, "spec")?)
                .map(|format| json!({ "path": path, "format": format })),
            other => return Err(format!("unknown action `{other}`: use inspect, read, edit or create")),
        };
        result.map(|value| super::pretty(&value)).map_err(|error| error.to_string())
    })
    .await
}

#[cfg(not(feature = "serve"))]
pub(super) async fn call(args: &Value) -> Result<String, String> {
    req_str(args, "action")?;
    Err("berth_office is not included in this build of berth".to_owned())
}

#[cfg(all(test, feature = "serve"))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn files_are_created_inspected_edited_and_left_alone_on_failure() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("demo.docx");
        let run = |mut args: Value| {
            args["path"] = json!(path);
            async move { call(&args).await }
        };
        let spec = json!({ "format": "docx", "title": "Doc", "blocks": [{ "type": "paragraph", "text": "Hello" }] });
        run(json!({ "action": "create", "spec": spec })).await.unwrap();
        assert!(run(json!({ "action": "inspect" })).await.unwrap().contains("/body/p[2]"));

        let good = json!({ "op": "set_text", "path": "/body/p[2]", "text": "Edited", "format": { "bold": true, "color": "#1D4ED8" } });
        run(json!({ "action": "edit", "ops": [good] })).await.unwrap();
        let read = json!({ "action": "read", "targetPath": "/body/p[2]" });
        let text = run(read.clone()).await.unwrap();
        assert!(text.contains("Edited") && text.contains("#1D4ED8"), "{text}");

        let ops = json!([
            { "op": "set_text", "path": "/body/p[2]", "text": "Half" },
            { "op": "set_text", "path": "/body/p[999]", "text": "Nope" }
        ]);
        run(json!({ "action": "edit", "ops": ops })).await.unwrap_err();
        assert_eq!(run(read).await.unwrap(), text, "一条失败，整批都不生效");

        for (args, hint) in [
            (json!({ "action": "edit" }), "`ops`"),
            (json!({ "action": "create", "spec": {} }), "`spec`"),
            (json!({ "action": "delete" }), "inspect, read, edit or create"),
        ] {
            let error = run(args).await.unwrap_err();
            assert!(error.contains(hint), "{error}");
        }
    }
}
