//! 基于标准 OTLP（`opentelemetry-proto`）的模型服务商 Token 用量遥测接收与聚合查询。
//!
//! 职责边界：
//! - 接收本机 loopback `/otel/v1/logs` 上报的 OTLP（Protobuf / JSON 双格式）；
//! - 零品牌分支：按 `tools/<agent>/tool.json` 的 `telemetry` 声明提取 `model` 与各分项 Token，
//!   同时内置通用 `berth.usage` 事件供任意扩展插件零配置直接上报；
//! - 只存按 `(provider_key, day, model, agent)` 累加后的统计值，不落任何对话内容或原始流水。

use std::collections::{BTreeMap, HashMap};

use chrono::{DateTime, Local, TimeZone, Utc};
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, KeyValue};
use prost::Message;
use sea_orm::{ConnectionTrait, DatabaseConnection, DbBackend, Statement};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// `tools/<agent>/tool.json` 中 `contributes.agent.telemetry` 的投影。
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryDeclaration {
    #[serde(default)]
    pub otlp: OtlpTelemetrySpec,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OtlpTelemetrySpec {
    #[serde(default)]
    pub log_events: Vec<OtlpLogEventRule>,
    #[serde(default)]
    pub tool_events: Vec<OtlpToolEventRule>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtlpLogEventRule {
    pub event_name: String,
    #[serde(default)]
    pub match_attributes: BTreeMap<String, String>,
    pub model_attribute: String,
    pub input_attribute: String,
    pub output_attribute: String,
    #[serde(default)]
    pub cache_read_attribute: Option<String>,
    #[serde(default)]
    pub cache_write_attribute: Option<String>,
    #[serde(default)]
    pub reasoning_attribute: Option<String>,
    #[serde(default)]
    pub ttft_ms_attribute: Option<String>,
    #[serde(default)]
    pub reasoning_effort_attribute: Option<String>,
    /// 上游 `input` 字段是否已包含 `cache_read`（如 OpenAI Responses API）；为 true 时自动剥离出未缓存输入。
    #[serde(default)]
    pub input_includes_cache: bool,
}

/// 工具调用事件映射规则（如 Bash / shell / 文件编辑 / MCP 调用统计）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtlpToolEventRule {
    pub event_name: String,
    #[serde(default)]
    pub match_attributes: BTreeMap<String, String>,
    pub tool_attribute: String,
    #[serde(default)]
    pub model_attribute: Option<String>,
    #[serde(default)]
    pub success_attribute: Option<String>,
    #[serde(default)]
    pub duration_ms_attribute: Option<String>,
}

/// 单次上报提取出的工具调用增量。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolUsageDelta {
    pub provider_key: String,
    pub created_at_ms: i64,
    pub day: String,
    pub tool_name: String,
    pub model: String,
    pub agent: String,
    pub calls: i64,
    pub success_calls: i64,
    pub total_duration_ms: i64,
}

/// 单次上报提取出的增量用量。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenUsageDelta {
    pub provider_key: String,
    pub created_at_ms: i64,
    pub day: String,
    pub model: String,
    pub agent: String,
    pub reasoning_effort: String,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub ttft_ms: Option<i64>,
}

/// 前端展示用的聚合报表。
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTokenUsageReport {
    pub provider_key: String,
    pub days: u32,
    pub summary: TokenUsageSummary,
    pub daily: Vec<DailyTokenUsage>,
    pub by_model: Vec<ModelTokenUsage>,
    pub recent: Vec<TelemetryEventRow>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEventRow {
    pub id: i64,
    pub kind: String,
    pub created_at_ms: i64,
    pub agent: String,
    pub model: String,
    pub tool_name: String,
    pub reasoning_effort: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub duration_ms: i64,
    pub success: bool,
}

/// 服务商列表用：某个账号或 API 在时间窗口内的 Token 总量（不分 Agent）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTokenTotal {
    pub provider_key: String,
    pub total_tokens: i64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageSummary {
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub total_tokens: i64,
    pub avg_ttft_ms: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DailyTokenUsage {
    pub day: String,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub total_tokens: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelTokenUsage {
    pub model: String,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub total_tokens: i64,
    pub avg_ttft_ms: i64,
}

/// 内置通用上报事件规则：任何无原生 OTLP 的插件扩展只需按此标准字段发 OTLP JSON 即可入库。
fn builtin_berth_usage_rule() -> OtlpLogEventRule {
    OtlpLogEventRule {
        event_name: "berth.usage".to_string(),
        match_attributes: BTreeMap::new(),
        model_attribute: "model".to_string(),
        input_attribute: "input_tokens".to_string(),
        output_attribute: "output_tokens".to_string(),
        cache_read_attribute: Some("cache_read_tokens".to_string()),
        cache_write_attribute: Some("cache_write_tokens".to_string()),
        reasoning_attribute: Some("reasoning_tokens".to_string()),
        ttft_ms_attribute: Some("ttft_ms".to_string()),
        reasoning_effort_attribute: Some("reasoning_effort".to_string()),
        input_includes_cache: false,
    }
}

/// 内置通用工具调用规则。
fn builtin_berth_tool_rule() -> OtlpToolEventRule {
    OtlpToolEventRule {
        event_name: "berth.tool".to_string(),
        match_attributes: BTreeMap::new(),
        tool_attribute: "tool_name".to_string(),
        model_attribute: Some("model".to_string()),
        success_attribute: Some("success".to_string()),
        duration_ms_attribute: Some("duration_ms".to_string()),
    }
}

struct AgentRules {
    log_events: Vec<OtlpLogEventRule>,
    tool_events: Vec<OtlpToolEventRule>,
}

/// 读取工具包 `tool.json` 中的 `telemetry` 声明；未声明或读取失败返回内置通用规则。
fn load_agent_rules(agent: &str) -> AgentRules {
    let mut rules = AgentRules {
        log_events: vec![builtin_berth_usage_rule()],
        tool_events: vec![builtin_berth_tool_rule()],
    };
    if agent.is_empty() || !crate::tool::path::is_valid_manifest_id(agent) {
        return rules;
    }
    let Some(asset) = crate::tool::asset_repository::load_tool_asset(agent)
        .ok()
        .flatten()
    else {
        return rules;
    };
    let Some(raw) = asset
        .agent_extension()
        .and_then(|ext| ext.get("telemetry"))
    else {
        return rules;
    };
    if let Ok(decl) = serde_json::from_value::<TelemetryDeclaration>(raw.clone()) {
        rules.log_events.extend(decl.otlp.log_events);
        rules.tool_events.extend(decl.otlp.tool_events);
    }
    rules
}

/// 入口：解析一份 OTLP `/v1/logs` 请求并原子累加进数据库（Token + 工具调用）。
pub async fn ingest_otlp_logs(
    conn: &DatabaseConnection,
    content_type: &str,
    provider_header: Option<&str>,
    agent_header: Option<&str>,
    body: &[u8],
) -> Result<usize, String> {
    let (token_deltas, tool_deltas) = extract_otlp_logs_with_loader(
        content_type,
        provider_header,
        agent_header,
        body,
        load_agent_rules,
    )?;
    let count = token_deltas.len() + tool_deltas.len();
    for delta in token_deltas {
        record_usage(conn, &delta).await?;
    }
    for delta in tool_deltas {
        record_tool_usage(conn, &delta).await?;
    }
    Ok(count)
}

/// 代理透传 2xx 响应的旁路用量提取（兼容 OpenAI Chat / OpenAI Responses / Anthropic / Gemini，
/// 同时支持非流式 JSON 与流式 SSE；仅服务于未启用原生 OTLP/扩展遥测的自定义 API 代理调用方）。
pub async fn ingest_proxy_response(
    conn: &DatabaseConnection,
    tap: &berth_provider_proxy::ProxyUsageTap,
) -> Result<bool, String> {
    let Some(delta) = extract_proxy_usage(tap) else {
        return Ok(false);
    };
    record_usage(conn, &delta).await?;
    Ok(true)
}

fn extract_proxy_usage(tap: &berth_provider_proxy::ProxyUsageTap) -> Option<TokenUsageDelta> {
    let (raw_id, _) = berth_tool_core::provider_injection::split_proxy_provider(&tap.provider);
    let provider_id = raw_id.parse::<i32>().ok()?;
    let provider_key = format!("provider:{provider_id}");

    let mut model = tap
        .request_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut input: i64 = 0;
    let mut output: i64 = 0;
    let mut cache_read: i64 = 0;
    let mut cache_write: i64 = 0;
    let mut reasoning: i64 = 0;

    // 大响应中段被截掉，切口可能落在多字节字符中间：宽松解码，不因此丢整条用量。
    let text = String::from_utf8_lossy(&tap.body);
    let trimmed = text.trim();
    if trimmed.starts_with('{') {
        if let Ok(json) = serde_json::from_str::<Value>(trimmed) {
            merge_usage_json(
                &json,
                &mut model,
                &mut input,
                &mut output,
                &mut cache_read,
                &mut cache_write,
                &mut reasoning,
            );
        }
    } else {
        for line in text.lines() {
            let line = line.trim();
            let Some(payload) = line.strip_prefix("data:") else {
                continue;
            };
            let payload = payload.trim();
            if payload.is_empty() || payload == "[DONE]" || !payload.starts_with('{') {
                continue;
            }
            if let Ok(json) = serde_json::from_str::<Value>(payload) {
                merge_usage_json(
                    &json,
                    &mut model,
                    &mut input,
                    &mut output,
                    &mut cache_read,
                    &mut cache_write,
                    &mut reasoning,
                );
            }
        }
    }

    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    let model = model.unwrap_or_else(|| tap.protocol.clone());
    let now = Local::now();
    Some(TokenUsageDelta {
        provider_key,
        created_at_ms: now.timestamp_millis(),
        day: now.format("%Y-%m-%d").to_string(),
        model,
        agent: "proxy".to_string(),
        reasoning_effort: String::new(),
        requests: 1,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        reasoning_tokens: reasoning,
        ttft_ms: (tap.ttft_ms > 0).then_some(tap.ttft_ms),
    })
}

fn merge_usage_json(
    json: &Value,
    model: &mut Option<String>,
    input: &mut i64,
    output: &mut i64,
    cache_read: &mut i64,
    cache_write: &mut i64,
    reasoning: &mut i64,
) {
    if let Some(m) = json
        .get("model")
        .or_else(|| json.pointer("/message/model"))
        .or_else(|| json.pointer("/response/model"))
        .or_else(|| json.get("modelVersion"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        *model = Some(m.to_string());
    }

    // 1) Anthropic: message_start.message.usage / 非流式顶层 usage / message_delta.usage
    if let Some(u) = json.pointer("/message/usage") {
        let i = json_i64(u.get("input_tokens")).unwrap_or(0).max(0);
        let o = json_i64(u.get("output_tokens")).unwrap_or(0).max(0);
        let cr = json_i64(u.get("cache_read_input_tokens")).unwrap_or(0).max(0);
        let cw = json_i64(u.get("cache_creation_input_tokens")).unwrap_or(0).max(0);
        if i > 0 {
            *input = i;
        }
        if o > 0 {
            *output = (*output).max(o);
        }
        if cr > 0 {
            *cache_read = cr;
        }
        if cw > 0 {
            *cache_write = cw;
        }
    }

    // 2) OpenAI Chat / OpenAI Responses / Anthropic 顶层 usage
    if let Some(u) = json.get("usage").or_else(|| json.pointer("/response/usage")) {
        if u.get("prompt_tokens").is_some() || u.get("completion_tokens").is_some() {
            let prompt = json_i64(u.get("prompt_tokens")).unwrap_or(0).max(0);
            let comp = json_i64(u.get("completion_tokens")).unwrap_or(0).max(0);
            let cr = json_i64(u.pointer("/prompt_tokens_details/cached_tokens"))
                .unwrap_or(0)
                .max(0);
            let r = json_i64(u.pointer("/completion_tokens_details/reasoning_tokens"))
                .unwrap_or(0)
                .max(0);
            *input = prompt.saturating_sub(cr);
            *output = comp;
            *cache_read = cr;
            *reasoning = r;
        } else if u.get("input_tokens").is_some() || u.get("output_tokens").is_some() {
            let raw_in = json_i64(u.get("input_tokens")).unwrap_or(0).max(0);
            let out = json_i64(u.get("output_tokens")).unwrap_or(0).max(0);
            let cr_openai = json_i64(u.pointer("/input_tokens_details/cached_tokens"))
                .unwrap_or(0)
                .max(0);
            let cr_anth = json_i64(u.get("cache_read_input_tokens")).unwrap_or(0).max(0);
            let cw_anth = json_i64(u.get("cache_creation_input_tokens")).unwrap_or(0).max(0);
            let r = json_i64(u.pointer("/output_tokens_details/reasoning_tokens"))
                .unwrap_or(0)
                .max(0);
            if cr_openai > 0 || u.get("input_tokens_details").is_some() {
                *input = raw_in.saturating_sub(cr_openai);
                *cache_read = cr_openai;
            } else {
                if raw_in > 0 {
                    *input = raw_in;
                }
                if cr_anth > 0 {
                    *cache_read = cr_anth;
                }
                if cw_anth > 0 {
                    *cache_write = cw_anth;
                }
            }
            if out > 0 {
                *output = out;
            }
            if r > 0 {
                *reasoning = r;
            }
        }
    }

    // 3) Gemini usageMetadata
    if let Some(u) = json.get("usageMetadata") {
        let prompt = json_i64(u.get("promptTokenCount")).unwrap_or(0).max(0);
        let cand = json_i64(u.get("candidatesTokenCount")).unwrap_or(0).max(0);
        let cr = json_i64(u.get("cachedContentTokenCount")).unwrap_or(0).max(0);
        let r = json_i64(u.get("thoughtsTokenCount")).unwrap_or(0).max(0);
        if prompt > 0 || cand > 0 {
            *input = prompt.saturating_sub(cr);
            // candidates 不含思考，与其他接口的 output（含思考）对齐。
            *output = cand + r;
            *cache_read = cr;
            *reasoning = r;
        }
    }
}

/// 解析 OTLP Logs（自动适配 `application/x-protobuf` 与 `application/json`）。
fn decode_otlp_logs(content_type: &str, body: &[u8]) -> Result<ExportLogsServiceRequest, String> {
    if content_type.to_ascii_lowercase().contains("protobuf") {
        return ExportLogsServiceRequest::decode(body)
            .map_err(|error| format!("invalid OTLP protobuf logs payload: {error}"));
    }
    match serde_json::from_slice::<ExportLogsServiceRequest>(body) {
        Ok(parsed) => Ok(parsed),
        Err(first_err) => {
            // 某些 OTLP JSON 客户端会把空 body 写成 null 或多出可选扩展字段；
            // 兜底用 serde_json::Value 规整后再交给标准结构体，兼顾标准复用与宽容解析。
            let value: Value = serde_json::from_slice(body)
                .map_err(|_| format!("invalid OTLP JSON logs payload: {first_err}"))?;
            parse_otlp_logs_json_fallback(&value).ok_or_else(|| {
                format!("invalid OTLP JSON logs payload: {first_err}")
            })
        }
    }
}

/// 宽容解析 OTLP JSON（仅在标准 `opentelemetry-proto` serde 反序列化遇未知/null 字段时兜底）。
fn parse_otlp_logs_json_fallback(root: &Value) -> Option<ExportLogsServiceRequest> {
    use opentelemetry_proto::tonic::logs::v1::{LogRecord, ResourceLogs, ScopeLogs};
    use opentelemetry_proto::tonic::resource::v1::Resource;

    let resource_logs = root.get("resourceLogs")?.as_array()?;
    let mut out_rl = Vec::with_capacity(resource_logs.len());
    for rl in resource_logs {
        let res_attrs = rl
            .pointer("/resource/attributes")
            .and_then(Value::as_array)
            .map(|items| parse_kv_array(items))
            .unwrap_or_default();
        let scope_logs = rl
            .get("scopeLogs")
            .and_then(Value::as_array)
            .map(|scopes| {
                scopes
                    .iter()
                    .map(|sl| {
                        let log_records = sl
                            .get("logRecords")
                            .and_then(Value::as_array)
                            .map(|records| {
                                records
                                    .iter()
                                    .map(|rec| {
                                        let attrs = rec
                                            .get("attributes")
                                            .and_then(Value::as_array)
                                            .map(|items| parse_kv_array(items))
                                            .unwrap_or_default();
                                        let time_unix_nano =
                                            json_u64(rec.get("timeUnixNano")).unwrap_or(0);
                                        let observed_time_unix_nano =
                                            json_u64(rec.get("observedTimeUnixNano")).unwrap_or(0);
                                        let event_name = rec
                                            .get("eventName")
                                            .and_then(Value::as_str)
                                            .unwrap_or_default()
                                            .to_string();
                                        LogRecord {
                                            time_unix_nano,
                                            observed_time_unix_nano,
                                            attributes: attrs,
                                            event_name,
                                            ..Default::default()
                                        }
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        ScopeLogs {
                            log_records,
                            ..Default::default()
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        out_rl.push(ResourceLogs {
            resource: Some(Resource {
                attributes: res_attrs,
                ..Default::default()
            }),
            scope_logs,
            ..Default::default()
        });
    }
    Some(ExportLogsServiceRequest {
        resource_logs: out_rl,
    })
}

fn parse_kv_array(items: &[Value]) -> Vec<KeyValue> {
    items
        .iter()
        .filter_map(|item| {
            let key = item.get("key")?.as_str()?.to_string();
            let val = item.get("value")?;
            let any = if let Some(s) = val.get("stringValue").and_then(Value::as_str) {
                Some(any_value::Value::StringValue(s.to_string()))
            } else if let Some(i) = json_i64(val.get("intValue")) {
                Some(any_value::Value::IntValue(i))
            } else if let Some(d) = val.get("doubleValue").and_then(Value::as_f64) {
                Some(any_value::Value::DoubleValue(d))
            } else { val.get("boolValue").and_then(Value::as_bool).map(any_value::Value::BoolValue) };
            Some(KeyValue {
                key,
                value: any.map(|v| opentelemetry_proto::tonic::common::v1::AnyValue {
                    value: Some(v),
                }),
                ..Default::default()
            })
        })
        .collect()
}

fn json_u64(val: Option<&Value>) -> Option<u64> {
    match val? {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn json_i64(val: Option<&Value>) -> Option<i64> {
    match val? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn extract_otlp_logs_with_loader<F>(
    content_type: &str,
    provider_header: Option<&str>,
    agent_header: Option<&str>,
    body: &[u8],
    load_rules: F,
) -> Result<(Vec<TokenUsageDelta>, Vec<ToolUsageDelta>), String>
where
    F: Fn(&str) -> AgentRules,
{
    let req = decode_otlp_logs(content_type, body)?;
    let mut token_out = Vec::new();
    let mut tool_out = Vec::new();
    let mut rule_cache: HashMap<String, AgentRules> = HashMap::new();

    for rl in req.resource_logs {
        let res_attrs = rl
            .resource
            .as_ref()
            .map(|r| kv_map(&r.attributes))
            .unwrap_or_default();
        let provider_key = res_attrs
            .get("berth.provider")
            .and_then(|v| attr_string(v))
            .or_else(|| provider_header.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string));
        let Some(provider_key) = provider_key.filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let agent = res_attrs
            .get("berth.agent")
            .and_then(|v| attr_string(v))
            .or_else(|| agent_header.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
            .unwrap_or_default();
        let rules = rule_cache
            .entry(agent.clone())
            .or_insert_with(|| load_rules(&agent));

        for sl in rl.scope_logs {
            for rec in sl.log_records {
                let attrs = kv_map(&rec.attributes);
                let event_name = attrs
                    .get("event.name")
                    .and_then(|v| attr_string(v))
                    .or_else(|| {
                        let name = rec.event_name.trim();
                        (!name.is_empty()).then(|| name.to_string())
                    });
                let Some(event_name) = event_name else {
                    continue;
                };
                let nanos = if rec.time_unix_nano > 0 {
                    rec.time_unix_nano
                } else {
                    rec.observed_time_unix_nano
                };
                let (created_at_ms, day) = local_ts_and_day_from_nanos(nanos);

                // 1) 匹配 Token 用量事件
                if let Some(rule) = rules.log_events.iter().find(|rule| {
                    rule.event_name == event_name
                        && rule.match_attributes.iter().all(|(k, expected)| {
                            attrs
                                .get(k.as_str())
                                .and_then(|v| attr_string(v))
                                .as_deref()
                                == Some(expected.as_str())
                        })
                }) {
                    if let Some(model) = attrs
                        .get(rule.model_attribute.as_str())
                        .and_then(|v| attr_string(v))
                        .filter(|s| !s.trim().is_empty())
                    {
                        let raw_input = attr_i64(attrs.get(rule.input_attribute.as_str())).max(0);
                        let output = attr_i64(attrs.get(rule.output_attribute.as_str())).max(0);
                        let cache_read = rule
                            .cache_read_attribute
                            .as_deref()
                            .map(|k| attr_i64(attrs.get(k)).max(0))
                            .unwrap_or(0);
                        let cache_write = rule
                            .cache_write_attribute
                            .as_deref()
                            .map(|k| attr_i64(attrs.get(k)).max(0))
                            .unwrap_or(0);
                        let reasoning = rule
                            .reasoning_attribute
                            .as_deref()
                            .map(|k| attr_i64(attrs.get(k)).max(0))
                            .unwrap_or(0);
                        let input = if rule.input_includes_cache {
                            raw_input.saturating_sub(cache_read)
                        } else {
                            raw_input
                        };
                        let ttft_ms = rule
                            .ttft_ms_attribute
                            .as_deref()
                            .map(|k| attr_i64(attrs.get(k)))
                            .filter(|ms| *ms > 0);
                        let reasoning_effort = rule
                            .reasoning_effort_attribute
                            .as_deref()
                            .and_then(|k| attrs.get(k))
                            .and_then(|v| attr_string(v))
                            .unwrap_or_default();
                        if input > 0 || output > 0 || cache_read > 0 || cache_write > 0 {
                            token_out.push(TokenUsageDelta {
                                provider_key: provider_key.clone(),
                                created_at_ms,
                                day: day.clone(),
                                model,
                                agent: agent.clone(),
                                reasoning_effort,
                                requests: 1,
                                input_tokens: input,
                                output_tokens: output,
                                cache_read_tokens: cache_read,
                                cache_write_tokens: cache_write,
                                reasoning_tokens: reasoning,
                                ttft_ms,
                            });
                        }
                    }
                    continue;
                }

                // 2) 匹配工具调用事件（Bash / shell / 文件编辑 / MCP 等）
                if let Some(rule) = rules.tool_events.iter().find(|rule| {
                    rule.event_name == event_name
                        && rule.match_attributes.iter().all(|(k, expected)| {
                            attrs
                                .get(k.as_str())
                                .and_then(|v| attr_string(v))
                                .as_deref()
                                == Some(expected.as_str())
                        })
                }) {
                    if let Some(tool_name) = attrs
                        .get(rule.tool_attribute.as_str())
                        .and_then(|v| attr_string(v))
                        .filter(|s| !s.trim().is_empty())
                    {
                        let model = rule
                            .model_attribute
                            .as_deref()
                            .and_then(|k| attrs.get(k))
                            .and_then(|v| attr_string(v))
                            .unwrap_or_default();
                        let ok = rule
                            .success_attribute
                            .as_deref()
                            .and_then(|k| attrs.get(k))
                            .map(attr_bool)
                            .unwrap_or(true);
                        let duration_ms = rule
                            .duration_ms_attribute
                            .as_deref()
                            .map(|k| attr_i64(attrs.get(k)).max(0))
                            .unwrap_or(0);
                        tool_out.push(ToolUsageDelta {
                            provider_key: provider_key.clone(),
                            created_at_ms,
                            day,
                            tool_name,
                            model,
                            agent: agent.clone(),
                            calls: 1,
                            success_calls: if ok { 1 } else { 0 },
                            total_duration_ms: duration_ms,
                        });
                    }
                }
            }
        }
    }

    Ok((token_out, tool_out))
}

fn kv_map(items: &[KeyValue]) -> HashMap<&str, &any_value::Value> {
    items
        .iter()
        .filter_map(|kv| {
            let v = kv.value.as_ref()?.value.as_ref()?;
            Some((kv.key.as_str(), v))
        })
        .collect()
}

fn attr_string(val: &any_value::Value) -> Option<String> {
    match val {
        any_value::Value::StringValue(s) => Some(s.trim().to_string()),
        any_value::Value::IntValue(i) => Some(i.to_string()),
        any_value::Value::DoubleValue(d) if d.is_finite() => Some(d.to_string()),
        any_value::Value::BoolValue(b) => Some(b.to_string()),
        _ => None,
    }
}

fn attr_i64(val: Option<&&any_value::Value>) -> i64 {
    let Some(val) = val else {
        return 0;
    };
    match val {
        any_value::Value::IntValue(i) => *i,
        any_value::Value::DoubleValue(d) if d.is_finite() => d.round() as i64,
        any_value::Value::StringValue(s) => s.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

fn attr_bool(val: &&any_value::Value) -> bool {
    match val {
        any_value::Value::BoolValue(b) => *b,
        any_value::Value::StringValue(s) => !matches!(
            s.trim().to_ascii_lowercase().as_str(),
            "false" | "0" | "no" | "fail" | "failed" | "error"
        ),
        any_value::Value::IntValue(i) => *i != 0,
        _ => true,
    }
}

fn local_ts_and_day_from_nanos(nanos: u64) -> (i64, String) {
    if nanos > 0 {
        let secs = (nanos / 1_000_000_000) as i64;
        let sub_nanos = (nanos % 1_000_000_000) as u32;
        if let Some(utc) = Utc.timestamp_opt(secs, sub_nanos).single() {
            let local = DateTime::<Local>::from(utc);
            return (
                utc.timestamp_millis(),
                local.format("%Y-%m-%d").to_string(),
            );
        }
    }
    let now = Local::now();
    (now.timestamp_millis(), now.format("%Y-%m-%d").to_string())
}

/// 每个服务商最多保留的最近遥测明细条数（滚动裁剪，防止表膨胀）。
const MAX_RECENT_EVENTS_PER_PROVIDER: i64 = 200;

async fn prune_recent_events(conn: &DatabaseConnection, provider_key: &str) {
    let _ = conn
        .execute(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            "DELETE FROM provider_telemetry_events \
             WHERE provider_key = ? AND id NOT IN ( \
               SELECT id FROM provider_telemetry_events \
               WHERE provider_key = ? \
               ORDER BY created_at_ms DESC, id DESC \
               LIMIT ? \
             )",
            [
                provider_key.to_string().into(),
                provider_key.to_string().into(),
                MAX_RECENT_EVENTS_PER_PROVIDER.into(),
            ],
        ))
        .await;
}

/// 原子累加一条 Token 用量到 `provider_token_usage`，并写入最近明细事件表。
pub async fn record_usage(
    conn: &DatabaseConnection,
    delta: &TokenUsageDelta,
) -> Result<(), String> {
    let now = Utc::now().to_rfc3339();
    let (ttft_sum, ttft_count) = match delta.ttft_ms {
        Some(ms) if ms > 0 => (ms, 1_i64),
        _ => (0_i64, 0_i64),
    };
    conn.execute(Statement::from_sql_and_values(
        DbBackend::Sqlite,
        "INSERT INTO provider_token_usage \
         (provider_key, day, model, agent, requests, input_tokens, output_tokens, \
          cache_read_tokens, cache_write_tokens, reasoning_tokens, total_ttft_ms, ttft_samples, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(provider_key, day, model, agent) DO UPDATE SET \
           requests = requests + excluded.requests, \
           input_tokens = input_tokens + excluded.input_tokens, \
           output_tokens = output_tokens + excluded.output_tokens, \
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, \
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens, \
           reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens, \
           total_ttft_ms = total_ttft_ms + excluded.total_ttft_ms, \
           ttft_samples = ttft_samples + excluded.ttft_samples, \
           updated_at = excluded.updated_at",
        [
            delta.provider_key.clone().into(),
            delta.day.clone().into(),
            delta.model.clone().into(),
            delta.agent.clone().into(),
            delta.requests.into(),
            delta.input_tokens.into(),
            delta.output_tokens.into(),
            delta.cache_read_tokens.into(),
            delta.cache_write_tokens.into(),
            delta.reasoning_tokens.into(),
            ttft_sum.into(),
            ttft_count.into(),
            now.into(),
        ],
    ))
    .await
    .map_err(|error| error.to_string())?;

    let _ = conn
        .execute(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            "INSERT INTO provider_telemetry_events \
             (provider_key, kind, created_at_ms, day, agent, model, tool_name, reasoning_effort, \
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, \
              duration_ms, success) \
             VALUES (?, 'request', ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, 1)",
            [
                delta.provider_key.clone().into(),
                delta.created_at_ms.into(),
                delta.day.clone().into(),
                delta.agent.clone().into(),
                delta.model.clone().into(),
                delta.reasoning_effort.clone().into(),
                delta.input_tokens.into(),
                delta.output_tokens.into(),
                delta.cache_read_tokens.into(),
                delta.cache_write_tokens.into(),
                delta.reasoning_tokens.into(),
                delta.ttft_ms.unwrap_or(0).into(),
            ],
        ))
        .await;
    prune_recent_events(conn, &delta.provider_key).await;
    Ok(())
}

/// 原子累加一条工具调用统计到 `provider_tool_usage`，并写入最近明细事件表。
pub async fn record_tool_usage(
    conn: &DatabaseConnection,
    delta: &ToolUsageDelta,
) -> Result<(), String> {
    let now = Utc::now().to_rfc3339();
    conn.execute(Statement::from_sql_and_values(
        DbBackend::Sqlite,
        "INSERT INTO provider_tool_usage \
         (provider_key, day, tool_name, agent, calls, success_calls, total_duration_ms, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(provider_key, day, tool_name, agent) DO UPDATE SET \
           calls = calls + excluded.calls, \
           success_calls = success_calls + excluded.success_calls, \
           total_duration_ms = total_duration_ms + excluded.total_duration_ms, \
           updated_at = excluded.updated_at",
        [
            delta.provider_key.clone().into(),
            delta.day.clone().into(),
            delta.tool_name.clone().into(),
            delta.agent.clone().into(),
            delta.calls.into(),
            delta.success_calls.into(),
            delta.total_duration_ms.into(),
            now.into(),
        ],
    ))
    .await
    .map_err(|error| error.to_string())?;

    let _ = conn
        .execute(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            "INSERT INTO provider_telemetry_events \
             (provider_key, kind, created_at_ms, day, agent, model, tool_name, reasoning_effort, \
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, \
              duration_ms, success) \
             VALUES (?, 'tool', ?, ?, ?, ?, ?, '', 0, 0, 0, 0, 0, ?, ?)",
            [
                delta.provider_key.clone().into(),
                delta.created_at_ms.into(),
                delta.day.clone().into(),
                delta.agent.clone().into(),
                delta.model.clone().into(),
                delta.tool_name.clone().into(),
                delta.total_duration_ms.into(),
                (if delta.success_calls > 0 { 1_i64 } else { 0_i64 }).into(),
            ],
        ))
        .await;
    prune_recent_events(conn, &delta.provider_key).await;
    Ok(())
}

/// 全部账号与 API 近 `days` 天（含今天）的 Token 总量，没用过的不返回。
pub async fn query_totals(
    conn: &DatabaseConnection,
    days: u32,
) -> Result<Vec<ProviderTokenTotal>, String> {
    let rows = conn
        .query_all(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            "SELECT provider_key, SUM(input_tokens + output_tokens + cache_read_tokens \
                    + cache_write_tokens) AS total \
             FROM provider_token_usage WHERE day >= ? \
             GROUP BY provider_key HAVING total > 0",
            [window_start(days).into()],
        ))
        .await
        .map_err(|error| error.to_string())?;
    rows.iter()
        .map(|row| {
            Ok(ProviderTokenTotal {
                provider_key: row.try_get("", "provider_key").map_err(|e| e.to_string())?,
                total_tokens: row.try_get("", "total").map_err(|e| e.to_string())?,
            })
        })
        .collect()
}

/// 近 `days` 天（含今天）窗口的起始日期。
fn window_start(days: u32) -> String {
    let first = Local::now().date_naive() - chrono::Days::new(u64::from(days.clamp(1, 365) - 1));
    first.format("%Y-%m-%d").to_string()
}

/// 按服务商与时间窗口（近 `days` 天，含今天）聚合查询 Token 用量，不区分 Agent。
pub async fn query_usage(
    conn: &DatabaseConnection,
    provider_key: &str,
    days: u32,
) -> Result<ProviderTokenUsageReport, String> {
    let days = days.clamp(1, 365);
    let first_str = window_start(days);

    let rows = conn
        .query_all(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            "SELECT day, model, requests, input_tokens, output_tokens, \
                    cache_read_tokens, cache_write_tokens, reasoning_tokens, \
                    total_ttft_ms, ttft_samples \
             FROM provider_token_usage \
             WHERE provider_key = ? AND day >= ? \
             ORDER BY day ASC, model ASC",
            [provider_key.to_string().into(), first_str.clone().into()],
        ))
        .await
        .map_err(|error| error.to_string())?;

    let mut summary = TokenUsageSummary::default();
    let mut summary_ttft_sum = 0_i64;
    let mut summary_ttft_samples = 0_i64;
    let mut daily_map: BTreeMap<String, DailyTokenUsage> = BTreeMap::new();
    let mut model_map: BTreeMap<String, (ModelTokenUsage, i64, i64)> = BTreeMap::new();

    for row in rows {
        let day: String = row.try_get("", "day").map_err(|e| e.to_string())?;
        let model: String = row.try_get("", "model").map_err(|e| e.to_string())?;
        let requests: i64 = row.try_get("", "requests").map_err(|e| e.to_string())?;
        let input: i64 = row.try_get("", "input_tokens").map_err(|e| e.to_string())?;
        let output: i64 = row.try_get("", "output_tokens").map_err(|e| e.to_string())?;
        let cache_read: i64 = row
            .try_get("", "cache_read_tokens")
            .map_err(|e| e.to_string())?;
        let cache_write: i64 = row
            .try_get("", "cache_write_tokens")
            .map_err(|e| e.to_string())?;
        let reasoning: i64 = row
            .try_get("", "reasoning_tokens")
            .map_err(|e| e.to_string())?;
        let ttft_sum: i64 = row
            .try_get("", "total_ttft_ms")
            .unwrap_or(0);
        let ttft_samples: i64 = row
            .try_get("", "ttft_samples")
            .unwrap_or(0);
        let total = input + output + cache_read + cache_write;

        summary.requests += requests;
        summary.input_tokens += input;
        summary.output_tokens += output;
        summary.cache_read_tokens += cache_read;
        summary.cache_write_tokens += cache_write;
        summary.reasoning_tokens += reasoning;
        summary.total_tokens += total;
        summary_ttft_sum += ttft_sum;
        summary_ttft_samples += ttft_samples;

        let d = daily_map.entry(day.clone()).or_insert(DailyTokenUsage {
            day,
            requests: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            total_tokens: 0,
        });
        d.requests += requests;
        d.input_tokens += input;
        d.output_tokens += output;
        d.cache_read_tokens += cache_read;
        d.cache_write_tokens += cache_write;
        d.reasoning_tokens += reasoning;
        d.total_tokens += total;

        let entry = model_map
            .entry(model.clone())
            .or_insert_with(|| {
                (
                    ModelTokenUsage {
                        model,
                        requests: 0,
                        input_tokens: 0,
                        output_tokens: 0,
                        cache_read_tokens: 0,
                        cache_write_tokens: 0,
                        reasoning_tokens: 0,
                        total_tokens: 0,
                        avg_ttft_ms: 0,
                    },
                    0,
                    0,
                )
            });
        entry.0.requests += requests;
        entry.0.input_tokens += input;
        entry.0.output_tokens += output;
        entry.0.cache_read_tokens += cache_read;
        entry.0.cache_write_tokens += cache_write;
        entry.0.reasoning_tokens += reasoning;
        entry.0.total_tokens += total;
        entry.1 += ttft_sum;
        entry.2 += ttft_samples;
    }

    summary.avg_ttft_ms = if summary_ttft_samples > 0 {
        summary_ttft_sum / summary_ttft_samples
    } else {
        0
    };

    let mut by_model: Vec<ModelTokenUsage> = model_map
        .into_values()
        .map(|(mut m, sum, samples)| {
            m.avg_ttft_ms = if samples > 0 { sum / samples } else { 0 };
            m
        })
        .collect();
    by_model.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens).then(a.model.cmp(&b.model)));

    let recent_rows = conn
        .query_all(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            "SELECT id, kind, created_at_ms, agent, model, tool_name, reasoning_effort, \
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, \
                    reasoning_tokens, duration_ms, success \
             FROM provider_telemetry_events \
             WHERE provider_key = ? AND day >= ? AND kind = 'request' \
             ORDER BY created_at_ms DESC, id DESC \
             LIMIT 50",
            [provider_key.to_string().into(), first_str.into()],
        ))
        .await
        .unwrap_or_default();

    let mut recent = Vec::with_capacity(recent_rows.len());
    for row in recent_rows {
        let Ok(id) = row.try_get::<i64>("", "id") else {
            continue;
        };
        recent.push(TelemetryEventRow {
            id,
            kind: row.try_get("", "kind").unwrap_or_default(),
            created_at_ms: row.try_get("", "created_at_ms").unwrap_or(0),
            agent: row.try_get("", "agent").unwrap_or_default(),
            model: row.try_get("", "model").unwrap_or_default(),
            tool_name: row.try_get("", "tool_name").unwrap_or_default(),
            reasoning_effort: row.try_get("", "reasoning_effort").unwrap_or_default(),
            input_tokens: row.try_get("", "input_tokens").unwrap_or(0),
            output_tokens: row.try_get("", "output_tokens").unwrap_or(0),
            cache_read_tokens: row.try_get("", "cache_read_tokens").unwrap_or(0),
            cache_write_tokens: row.try_get("", "cache_write_tokens").unwrap_or(0),
            reasoning_tokens: row.try_get("", "reasoning_tokens").unwrap_or(0),
            duration_ms: row.try_get("", "duration_ms").unwrap_or(0),
            success: row.try_get::<i64>("", "success").unwrap_or(1) != 0,
        });
    }

    Ok(ProviderTokenUsageReport {
        provider_key: provider_key.to_string(),
        days,
        summary,
        daily: daily_map.into_values().collect(),
        by_model,
        recent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::fresh_in_memory_db;

    fn codex_rule() -> OtlpLogEventRule {
        OtlpLogEventRule {
            event_name: "codex.sse_event".into(),
            match_attributes: BTreeMap::from([(
                "event.kind".into(),
                "response.completed".into(),
            )]),
            model_attribute: "model".into(),
            input_attribute: "input_token_count".into(),
            output_attribute: "output_token_count".into(),
            cache_read_attribute: Some("cached_token_count".into()),
            cache_write_attribute: Some("cache_write_token_count".into()),
            reasoning_attribute: Some("reasoning_token_count".into()),
            ttft_ms_attribute: Some("ttft_ms".into()),
            reasoning_effort_attribute: Some("model_reasoning_effort".into()),
            input_includes_cache: true,
        }
    }

    fn codex_tool_rule() -> OtlpToolEventRule {
        OtlpToolEventRule {
            event_name: "codex.tool_result".into(),
            match_attributes: BTreeMap::new(),
            tool_attribute: "tool_name".into(),
            model_attribute: Some("model".into()),
            success_attribute: Some("success".into()),
            duration_ms_attribute: Some("duration_ms".into()),
        }
    }

    /// 回归测试：直接解析真实 Codex CLI 发出的 OTLP JSON 包，精确提取 provider、model、token 与工具调用。
    #[test]
    fn extracts_real_codex_otlp_json_payload() {
        let payload = br#"{
          "resourceLogs": [{
            "resource": {
              "attributes": [
                {"key": "berth.provider", "value": {"stringValue": "login:chatgpt"}},
                {"key": "berth.agent", "value": {"stringValue": "codex"}}
              ]
            },
            "scopeLogs": [{
              "logRecords": [{
                "timeUnixNano": "0",
                "observedTimeUnixNano": "1796391812686313717",
                "body": null,
                "attributes": [
                  {"key": "event.name", "value": {"stringValue": "codex.sse_event"}},
                  {"key": "event.kind", "value": {"stringValue": "response.completed"}},
                  {"key": "model", "value": {"stringValue": "gpt-6.1-sol"}},
                  {"key": "input_token_count", "value": {"stringValue": "20086"}},
                  {"key": "output_token_count", "value": {"stringValue": "5"}},
                  {"key": "cached_token_count", "value": {"intValue": "12160"}},
                  {"key": "cache_write_token_count", "value": {"intValue": "0"}},
                  {"key": "reasoning_token_count", "value": {"intValue": "0"}}
                ]
              }, {
                "timeUnixNano": "0",
                "observedTimeUnixNano": "1796391813000000000",
                "body": null,
                "attributes": [
                  {"key": "event.name", "value": {"stringValue": "codex.tool_result"}},
                  {"key": "tool_name", "value": {"stringValue": "shell_command"}},
                  {"key": "success", "value": {"stringValue": "true"}},
                  {"key": "duration_ms", "value": {"intValue": "340"}}
                ]
              }]
            }]
          }]
        }"#;

        let (deltas, tools) = extract_otlp_logs_with_loader(
            "application/json",
            None,
            None,
            payload,
            |_| AgentRules {
                log_events: vec![builtin_berth_usage_rule(), codex_rule()],
                tool_events: vec![builtin_berth_tool_rule(), codex_tool_rule()],
            },
        )
        .expect("parse codex otlp");

        assert_eq!(deltas.len(), 1);
        let d = &deltas[0];
        assert_eq!(d.provider_key, "login:chatgpt");
        assert_eq!(d.agent, "codex");
        assert_eq!(d.model, "gpt-6.1-sol");
        // input_includes_cache=true：20086 - 12160 = 7926（未缓存输入）
        assert_eq!(d.input_tokens, 7926);
        assert_eq!(d.output_tokens, 5);
        assert_eq!(d.cache_read_tokens, 12160);
        assert_eq!(d.requests, 1);

        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].tool_name, "shell_command");
        assert_eq!(tools[0].calls, 1);
        assert_eq!(tools[0].success_calls, 1);
        assert_eq!(tools[0].total_duration_ms, 340);
    }

    /// 按仓库里真实的 `tool.json` 声明解析一批事件（归属走请求头，与 Grok 相同）。
    fn extract_with_plugin(
        manifest: &str,
        events: &[(&str, Value)],
    ) -> (Vec<TokenUsageDelta>, Vec<ToolUsageDelta>) {
        let manifest: Value = serde_json::from_str(manifest).unwrap();
        let raw = manifest
            .pointer("/contributes/agent/telemetry")
            .expect("telemetry declaration");
        let records: Vec<Value> = events
            .iter()
            .map(|(name, attrs)| {
                let mut attributes =
                    vec![serde_json::json!({"key": "event.name", "value": {"stringValue": name}})];
                for (key, value) in attrs.as_object().unwrap() {
                    let value = match value {
                        Value::Number(n) => serde_json::json!({"intValue": n.to_string()}),
                        other => serde_json::json!({"stringValue": other}),
                    };
                    attributes.push(serde_json::json!({"key": key, "value": value}));
                }
                serde_json::json!({"timeUnixNano": "1796391812686313717", "attributes": attributes})
            })
            .collect();
        let body = serde_json::json!({"resourceLogs": [{
            "resource": {"attributes": []},
            "scopeLogs": [{"logRecords": records}]
        }]});
        extract_otlp_logs_with_loader(
            "application/json",
            Some("login:x"),
            Some("agent"),
            &serde_json::to_vec(&body).unwrap(),
            |_| {
                let decl: TelemetryDeclaration = serde_json::from_value(raw.clone()).unwrap();
                AgentRules {
                    log_events: decl.otlp.log_events,
                    tool_events: decl.otlp.tool_events,
                }
            },
        )
        .unwrap()
    }

    /// (未缓存输入, 输出, 缓存读, 缓存写, 首字)
    fn tokens(delta: &TokenUsageDelta) -> (i64, i64, i64, i64, Option<i64>) {
        (
            delta.input_tokens,
            delta.output_tokens,
            delta.cache_read_tokens,
            delta.cache_write_tokens,
            delta.ttft_ms,
        )
    }

    // 以下事件名与数值抓自真实上报（Claude Code 2.1.355、Grok 1.0.112、Antigravity 1.6.4）；
    // Grok 的 tool_result 取自其自带文档。
    #[test]
    fn claude_declaration_matches_real_events() {
        let (usage, tools) = extract_with_plugin(
            include_str!("../../../../../plugins/claude/tool.json"),
            &[
                ("api_request", serde_json::json!({"model": "claude-haiku-5-5", "input_tokens": 26,
                    "output_tokens": 20, "cache_read_tokens": 4378, "cache_creation_tokens": 440,
                    "duration_ms": 1092, "ttft_ms": 1091})),
                ("tool_result", serde_json::json!({"tool_name": "Bash", "success": "true", "duration_ms": "35"})),
            ],
        );
        assert_eq!(usage.len(), 1);
        assert_eq!(tokens(&usage[0]), (26, 20, 4378, 440, Some(1091)));
        assert_eq!((tools[0].tool_name.as_str(), tools[0].total_duration_ms), ("Bash", 35));
    }

    #[test]
    fn grok_declaration_matches_real_events() {
        let (usage, tools) = extract_with_plugin(
            include_str!("../../../../../plugins/grok/tool.json"),
            &[
                ("grok_code.api_request", serde_json::json!({"model": "grok-4.6", "duration_ms": 1845,
                    "input_tokens": 28025, "output_tokens": 21, "reasoning_tokens": 18,
                    "cache_read_tokens": 27904, "cache_creation_tokens": 0})),
                ("grok_code.tool_result", serde_json::json!({"tool_name": "run_terminal_command",
                    "success": "true", "duration_ms": 12})),
            ],
        );
        assert_eq!(usage.len(), 1);
        // input 含缓存：28025 - 27904 = 121
        assert_eq!(tokens(&usage[0]), (121, 21, 27904, 0, None));
        assert_eq!(usage[0].provider_key, "login:x");
        assert_eq!(tools[0].tool_name, "run_terminal_command");
    }

    #[test]
    fn agy_declaration_matches_real_events() {
        let (usage, tools) = extract_with_plugin(
            include_str!("../../../../../plugins/agy/tool.json"),
            &[
                ("antigravity.gen_ai.usage", serde_json::json!({"gen_ai.response.model": "gemini-4-neon",
                    "gen_ai.usage.input_tokens": 2624, "gen_ai.usage.output_tokens": 50,
                    "gen_ai.usage.cache_read.input_tokens": 10189,
                    "gen_ai.usage.cache_creation.input_tokens": 0,
                    "antigravity.usage.thinking_output_tokens": 11,
                    "gen_ai.server.time_to_first_token_ms": 6904})),
                ("antigravity.tool.execution", serde_json::json!({"gen_ai.tool.name": "run_command",
                    "antigravity.duration_ms": 6})),
            ],
        );
        assert_eq!(usage.len(), 1);
        // input 不含缓存，原样计
        assert_eq!(tokens(&usage[0]), (2624, 50, 10189, 0, Some(6904)));
        assert_eq!(tools[0].tool_name, "run_command");
    }

    fn tap(body: Vec<u8>) -> berth_provider_proxy::ProxyUsageTap {
        berth_provider_proxy::ProxyUsageTap {
            provider: "7".into(),
            protocol: "gemini".into(),
            request_model: Some("m".into()),
            status: 200,
            content_type: "text/event-stream".into(),
            ttft_ms: 5,
            body,
        }
    }

    #[test]
    fn proxy_usage_survives_a_cut_inside_a_multibyte_char() {
        // 中段截断后尾部从「中」的第二个字节开始。
        let mut body = b"data: {\"x\":1}\n".to_vec();
        body.extend_from_slice(&"中".as_bytes()[1..]);
        body.extend_from_slice(
            b"\ndata: {\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":7,\"prompt_tokens_details\":{\"cached_tokens\":40}}}\n",
        );
        let usage = extract_proxy_usage(&tap(body)).expect("usage");
        assert_eq!(tokens(&usage), (60, 7, 40, 0, Some(5)));
    }

    #[test]
    fn proxy_gemini_output_includes_thinking() {
        let usage = extract_proxy_usage(&tap(
            br#"{"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":3,"thoughtsTokenCount":5}}"#.to_vec(),
        ))
        .expect("usage");
        assert_eq!((usage.output_tokens, usage.reasoning_tokens), (8, 5));
    }

    #[tokio::test]
    async fn records_and_aggregates_provider_token_usage() {
        let db = fresh_in_memory_db().await;
        let today = Local::now().format("%Y-%m-%d").to_string();
        let now_ms = Local::now().timestamp_millis();

        record_usage(
            &db.conn,
            &TokenUsageDelta {
                provider_key: "provider:7".into(),
                created_at_ms: now_ms,
                day: today.clone(),
                model: "gpt-5.4".into(),
                agent: "codex".into(),
                reasoning_effort: "medium".into(),
                requests: 1,
                input_tokens: 1000,
                output_tokens: 200,
                cache_read_tokens: 500,
                cache_write_tokens: 0,
                reasoning_tokens: 50,
                ttft_ms: Some(1200),
            },
        )
        .await
        .unwrap();
        record_usage(
            &db.conn,
            &TokenUsageDelta {
                provider_key: "provider:7".into(),
                created_at_ms: now_ms + 1000,
                day: today.clone(),
                model: "gpt-5.4".into(),
                agent: "pi".into(),
                reasoning_effort: "high".into(),
                requests: 1,
                input_tokens: 2000,
                output_tokens: 300,
                cache_read_tokens: 1000,
                cache_write_tokens: 100,
                reasoning_tokens: 0,
                ttft_ms: Some(1800),
            },
        )
        .await
        .unwrap();

        let report = query_usage(&db.conn, "provider:7", 7).await.unwrap();
        assert_eq!(report.summary.requests, 2);
        assert_eq!(report.summary.input_tokens, 3000);
        assert_eq!(report.summary.output_tokens, 500);
        assert_eq!(report.summary.cache_read_tokens, 1500);
        assert_eq!(report.summary.cache_write_tokens, 100);
        assert_eq!(report.summary.reasoning_tokens, 50);
        assert_eq!(report.summary.avg_ttft_ms, 1500);
        assert_eq!(report.by_model.len(), 1);
        assert_eq!(report.by_model[0].model, "gpt-5.4");
        assert_eq!(report.by_model[0].avg_ttft_ms, 1500);
        assert_eq!(report.daily.len(), 1);
        assert_eq!(report.recent.len(), 2);

        // 工具调用不算服务商用量；列表总量与详情一致。
        record_tool_usage(
            &db.conn,
            &ToolUsageDelta {
                provider_key: "provider:7".into(),
                created_at_ms: now_ms + 2000,
                day: today,
                tool_name: "Bash".into(),
                model: "gpt-5.4".into(),
                agent: "pi".into(),
                calls: 1,
                success_calls: 1,
                total_duration_ms: 5,
            },
        )
        .await
        .unwrap();
        let report = query_usage(&db.conn, "provider:7", 7).await.unwrap();
        assert_eq!(report.recent.len(), 2);
        assert_eq!(
            query_totals(&db.conn, 7).await.unwrap(),
            [ProviderTokenTotal {
                provider_key: "provider:7".into(),
                total_tokens: report.summary.total_tokens,
            }]
        );
    }
}
