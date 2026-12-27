//! `berth_office`：看结构、读内容、批量修改、新建 Word / PPT / Excel。实现在 `berth_core::office`。

use serde_json::{json, Value};

use super::{req_str, skills};

const GUIDE: &str = "office.md";

/// 每种改法的参数：`inspect` 的结果后面带一份（下一步多半就是改），写错时报错里也带。
const OPS: &str = "ops, applied in order, all or nothing: set_text{path,text,format?} (text is the full new text; unchanged words keep their formatting), set_format{path,format}, insert_paragraph{afterPath?,text,heading?}, insert_table_row{tablePath,afterRow?,cells[]}, delete_node{path}, add_slide{afterSlide?,title?,body? (one string, a line per bullet)}, delete_slide{slide}, set_cell{path,value} (xlsx). Each is {op: name, ...}; format is {bold,italic,fontSizePt,color: #RRGGBB,align} for a whole paragraph. Earlier ops shift later paths: change text first, then insert, then delete from the end.";
const SPEC: &str = "spec is {format: docx, title?, blocks: [{type: heading, level, text} | {type: paragraph, text} | {type: table, rows: string[][]}]} | {format: pptx, slides: [{title, body: string[]}]} | {format: xlsx, sheets: [{name, rows: cell[][]}]}.";

pub(super) fn definition() -> Value {
    json!({
        "name": "berth_office",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["inspect", "read", "edit", "create"] },
                "path": { "type": "string" },
                "targetPath": { "type": "string", "description": "read: element path from inspect." },
                "ops": { "type": "array", "items": { "type": "object" }, "description": "edit: all changes in one call, e.g. {op: set_text, path, text}." },
                "spec": { "type": "object", "description": "create: {format: docx, blocks: [{type, text}]} | {format: pptx, slides: [{title, body: []}]} | {format: xlsx, sheets: [{name, rows: [[]]}]}." },
                "maxItems": { "type": "integer", "description": "inspect: default 200." },
                "maxBytes": { "type": "integer", "description": "inspect: default 32768." }
            },
            "required": ["action", "path"]
        }
    })
}

#[cfg(feature = "serve")]
pub(super) async fn call(args: &Value) -> Result<String, String> {
    use berth_core::office;

    fn parse<T: serde::de::DeserializeOwned>(args: &Value, key: &str, shape: &str) -> Result<T, String> {
        let value = args.get(key).cloned().ok_or_else(|| format!("missing required argument `{key}`. {shape}"))?;
        serde_json::from_value(value)
            .map_err(|error| format!("invalid `{key}`: {error}. {shape} More:{}", skills::read_first(GUIDE)))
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
            "edit" => office::edit(&path, &parse::<Vec<office::OfficeEditOp>>(&args, "ops", OPS)?).map(|done| json!(done)),
            "create" => office::create(&path, &parse::<office::CreateSpec>(&args, "spec", SPEC)?)
                .map(|format| json!({ "path": path, "format": format })),
            other => return Err(format!("unknown action `{other}`: use inspect, read, edit or create")),
        };
        let mut out = result.map(|value| super::pretty(&value)).map_err(|error| error.to_string())?;
        if action == "inspect" {
            out += &format!("\n\nTo change it, `edit` with {OPS}");
        }
        Ok(out)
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
        let found = run(json!({ "action": "inspect" })).await.unwrap();
        assert!(found.contains("/body/p[2]") && found.contains("set_text{path,text"), "{found}");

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
            (json!({ "action": "edit", "ops": [{ "op": "nope" }] }), "set_text{path,text"),
            (json!({ "action": "create", "spec": {} }), "blocks: ["),
            (json!({ "action": "delete" }), "inspect, read, edit or create"),
        ] {
            let error = run(args).await.unwrap_err();
            assert!(error.contains(hint), "{error}");
        }
    }
}
